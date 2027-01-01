// vfpga_top.v - SoundLab-FBB 48kHz Stereo Fixed-Point Audio DSP (AXI4-Stream)
// Pipeline: [Built-in Synth | External s_axis] -> Drive/Sat -> 1-pole LPF -> Bitcrusher -> Delay -> Master Gain -> [Bypass Mux]
// 1 AXI4-Stream beat = {R[15:0], L[15:0]} signed 16-bit stereo sample.
module vfpga_top (
    input  wire        clk,
    input  wire        rst_n,

    // Standard F-BB MMIO register bus (dsp_ctrl0 @ 0x40007000)
    input  wire [31:0] addr,
    input  wire [31:0] w_data,
    input  wire        w_en,
    output reg  [31:0] r_data,

    // AXI4-Stream Slave (from AXI DMA MM2S)
    input  wire [31:0] s_axis_tdata,
    input  wire        s_axis_tvalid,
    output wire        s_axis_tready,
    input  wire        s_axis_tlast,

    // AXI4-Stream Master (to AXI DMA S2MM)
    output reg  [31:0] m_axis_tdata,
    output reg         m_axis_tvalid,
    input  wire        m_axis_tready,
    output reg         m_axis_tlast
);
    // Register addresses (matching config.gtr)
    localparam [31:0] ADDR_CTRL_FLAGS     = 32'h40007000;
    localparam [31:0] ADDR_OSC_WAVE       = 32'h40007004;
    localparam [31:0] ADDR_OSC_FREQ_HZ    = 32'h40007008;
    localparam [31:0] ADDR_DRIVE          = 32'h4000700C;
    localparam [31:0] ADDR_LPF_ALPHA      = 32'h40007010;
    localparam [31:0] ADDR_BITCRUSH_BITS  = 32'h40007014;
    localparam [31:0] ADDR_BITCRUSH_HOLD  = 32'h40007018;
    localparam [31:0] ADDR_DELAY_SAMPLES  = 32'h4000701C;
    localparam [31:0] ADDR_DELAY_FEEDBACK = 32'h40007020;
    localparam [31:0] ADDR_DELAY_MIX      = 32'h40007024;
    localparam [31:0] ADDR_MASTER_GAIN    = 32'h40007028;
    localparam [31:0] ADDR_SOFT_CLIP      = 32'h4000702C;
    localparam [31:0] ADDR_SRC_WR_POS     = 32'h40007030;
    localparam [31:0] ADDR_SRC_RD_POS     = 32'h40007034;
    localparam [31:0] ADDR_FRAMES_OUT     = 32'h40007038;
    localparam [31:0] ADDR_XRUN_CNT       = 32'h4000703C;
    localparam [31:0] ADDR_PLAY_STATE     = 32'h40007040;
    localparam [31:0] ADDR_RESET_DSP      = 32'h40007044;

    localparam [14:0] DELAY_BUF_DEPTH     = 15'd16384;

    // Control registers
    reg [31:0] reg_ctrl_flags;     // bit0: SRC_SELECT (0=synth,1=ext), bit1: BYPASS, bit2: WAVE_GATE, bit3: EXT_PAUSE (SW-managed)
    reg [31:0] reg_osc_wave;       // 0=Saw, 1=Square, 2=Sine, 3=Triangle
    reg [31:0] reg_osc_freq_hz;    // 0..24000 Hz (UI 20..4000, Bode sweep up to 12000)
    reg [31:0] reg_drive;          // Q8.8 (256=1.0x, 0..2048)
    reg [31:0] reg_lpf_alpha;      // Q0.8 (1..256, 256=full open)
    reg [31:0] reg_bc_bits;        // 1..16
    reg [31:0] reg_bc_hold;        // 1..32
    reg [31:0] reg_dly_samples;    // 1..16383 frames
    reg [31:0] reg_dly_feedback;   // Q0.8 (0..230)
    reg [31:0] reg_dly_mix;        // Q0.8 (0=dry, 256=wet)
    reg [31:0] reg_master_gain;    // Q8.8 (0..512, 256=1.0x)
    reg [31:0] reg_soft_clip;      // bit0: 1=soft knee, 0=hard clip
    reg [31:0] reg_src_wr_pos;
    reg [31:0] reg_src_rd_pos;
    reg [31:0] reg_frames_out;
    reg [31:0] reg_xrun_cnt;
    reg [31:0] reg_play_state;

    // DSP internal state (Stage 1)
    reg [31:0]        phase_acc;
    reg signed [31:0] lpf_state_l;
    reg signed [31:0] lpf_state_r;
    reg [31:0]        bc_cnt;
    reg signed [15:0] bc_hold_l;
    reg signed [15:0] bc_hold_r;

    // Pipeline registers between Stage 1 (Drive/LPF/Bitcrusher) and Stage 2 (Delay/MasterGain/Bypass)
    reg               p1_valid;
    reg               p1_last;
    reg signed [15:0] p1_in_l;
    reg signed [15:0] p1_in_r;
    reg signed [15:0] p1_s3_l;
    reg signed [15:0] p1_s3_r;
    reg               p1_dly_valid;
    reg               p1_fwd_en;
    reg [31:0]        p1_fwd_data;

    // Dedicated synchronous SDP Block RAM (no async reset, Vivado BRAM inference)
    (* ram_style = "block" *) reg [31:0] delay_mem [0:16383];
    reg [31:0]        p1_bram_rdata;
    reg [13:0]        dly_wr_ptr;
    reg [14:0]        dly_count;

    // RESET_DSP strobe stalls s_axis_tready for 1 cycle so incoming beats cannot cancel reset
    wire do_reset = w_en && (addr == ADDR_RESET_DSP) && (w_data != 32'd0);
    wire pipe_en  = !do_reset && (!m_axis_tvalid || m_axis_tready);
    assign s_axis_tready = pipe_en;

    // MMIO read mux
    always @(*) begin
        case (addr)
            ADDR_CTRL_FLAGS:     r_data = reg_ctrl_flags;
            ADDR_OSC_WAVE:       r_data = reg_osc_wave;
            ADDR_OSC_FREQ_HZ:    r_data = reg_osc_freq_hz;
            ADDR_DRIVE:          r_data = reg_drive;
            ADDR_LPF_ALPHA:      r_data = reg_lpf_alpha;
            ADDR_BITCRUSH_BITS:  r_data = reg_bc_bits;
            ADDR_BITCRUSH_HOLD:  r_data = reg_bc_hold;
            ADDR_DELAY_SAMPLES:  r_data = reg_dly_samples;
            ADDR_DELAY_FEEDBACK: r_data = reg_dly_feedback;
            ADDR_DELAY_MIX:      r_data = reg_dly_mix;
            ADDR_MASTER_GAIN:    r_data = reg_master_gain;
            ADDR_SOFT_CLIP:      r_data = reg_soft_clip;
            ADDR_SRC_WR_POS:     r_data = reg_src_wr_pos;
            ADDR_SRC_RD_POS:     r_data = reg_src_rd_pos;
            ADDR_FRAMES_OUT:     r_data = reg_frames_out;
            ADDR_XRUN_CNT:       r_data = reg_xrun_cnt;
            ADDR_PLAY_STATE:     r_data = reg_play_state;
            ADDR_RESET_DSP:      r_data = 32'd0;
            default:             r_data = 32'hdeadbeef;
        endcase
    end

    // Quarter-wave 64-entry sine LUT (peak = 16000)
    function automatic signed [15:0] sine_q(input [5:0] idx);
        begin
            case (idx)
                6'd0:  sine_q = 16'sd0;     6'd1:  sine_q = 16'sd393;   6'd2:  sine_q = 16'sd785;   6'd3:  sine_q = 16'sd1177;
                6'd4:  sine_q = 16'sd1568;  6'd5:  sine_q = 16'sd1959;  6'd6:  sine_q = 16'sd2348;  6'd7:  sine_q = 16'sd2735;
                6'd8:  sine_q = 16'sd3121;  6'd9:  sine_q = 16'sd3506;  6'd10: sine_q = 16'sd3888;  6'd11: sine_q = 16'sd4267;
                6'd12: sine_q = 16'sd4645;  6'd13: sine_q = 16'sd5019;  6'd14: sine_q = 16'sd5390;  6'd15: sine_q = 16'sd5758;
                6'd16: sine_q = 16'sd6123;  6'd17: sine_q = 16'sd6484;  6'd18: sine_q = 16'sd6841;  6'd19: sine_q = 16'sd7194;
                6'd20: sine_q = 16'sd7542;  6'd21: sine_q = 16'sd7886;  6'd22: sine_q = 16'sd8226;  6'd23: sine_q = 16'sd8560;
                6'd24: sine_q = 16'sd8889;  6'd25: sine_q = 16'sd9213;  6'd26: sine_q = 16'sd9531;  6'd27: sine_q = 16'sd9844;
                6'd28: sine_q = 16'sd10150; 6'd29: sine_q = 16'sd10451; 6'd30: sine_q = 16'sd10745; 6'd31: sine_q = 16'sd11033;
                6'd32: sine_q = 16'sd11314; 6'd33: sine_q = 16'sd11588; 6'd34: sine_q = 16'sd11855; 6'd35: sine_q = 16'sd12115;
                6'd36: sine_q = 16'sd12368; 6'd37: sine_q = 16'sd12614; 6'd38: sine_q = 16'sd12851; 6'd39: sine_q = 16'sd13081;
                6'd40: sine_q = 16'sd13304; 6'd41: sine_q = 16'sd13518; 6'd42: sine_q = 16'sd13724; 6'd43: sine_q = 16'sd13921;
                6'd44: sine_q = 16'sd14111; 6'd45: sine_q = 16'sd14292; 6'd46: sine_q = 16'sd14464; 6'd47: sine_q = 16'sd14627;
                6'd48: sine_q = 16'sd14782; 6'd49: sine_q = 16'sd14928; 6'd50: sine_q = 16'sd15065; 6'd51: sine_q = 16'sd15192;
                6'd52: sine_q = 16'sd15311; 6'd53: sine_q = 16'sd15420; 6'd54: sine_q = 16'sd15521; 6'd55: sine_q = 16'sd15611;
                6'd56: sine_q = 16'sd15693; 6'd57: sine_q = 16'sd15764; 6'd58: sine_q = 16'sd15827; 6'd59: sine_q = 16'sd15880;
                6'd60: sine_q = 16'sd15923; 6'd61: sine_q = 16'sd15957; 6'd62: sine_q = 16'sd15981; 6'd63: sine_q = 16'sd15995;
            endcase
        end
    endfunction

    function automatic signed [15:0] eval_osc(
        input [15:0] ph_hi, // ph[31:16]
        input [1:0]  wave,
        input        gate
    );
        reg [1:0]  quad;
        reg [5:0]  qidx;
        reg [5:0]  qrev;
        reg signed [15:0] smag;
        reg [14:0] tri_u;
        begin
            if (!gate) begin
                eval_osc = 16'sd0;
            end else begin
                case (wave)
                    2'd0: begin // Saw (-16384..16383)
                        eval_osc = $signed(ph_hi) >>> 1;
                    end
                    2'd1: begin // Square (-12000 / +12000)
                        eval_osc = ph_hi[15] ? -16'sd12000 : 16'sd12000;
                    end
                    2'd2: begin // Sine (quarter-wave LUT)
                        quad = ph_hi[15:14];
                        qidx = ph_hi[13:8];
                        qrev = (~qidx) + 6'd1; // exact (64 - qidx) mod 64
                        if (quad == 2'd0) begin
                            eval_osc = sine_q(qidx);
                        end else if (quad == 2'd1) begin
                            smag = (qidx == 6'd0) ? 16'sd16000 : sine_q(qrev);
                            eval_osc = smag;
                        end else if (quad == 2'd2) begin
                            eval_osc = -sine_q(qidx);
                        end else begin
                            smag = (qidx == 6'd0) ? 16'sd16000 : sine_q(qrev);
                            eval_osc = -smag;
                        end
                    end
                    default: begin // Triangle (-16384..16383)
                        tri_u = ph_hi[15] ? (~ph_hi[14:0]) : ph_hi[14:0];
                        eval_osc = $signed({1'b0, tri_u}) - 16'sd16384;
                    end
                endcase
            end
        end
    endfunction

    function automatic signed [15:0] clamp16(input signed [31:0] x);
        begin
            if (x > 32'sd32767)       clamp16 = 16'sd32767;
            else if (x < -32'sd32767) clamp16 = -16'sd32767;
            else                      clamp16 = x[15:0];
        end
    endfunction

    function automatic signed [15:0] apply_drive(
        input signed [15:0] x,
        input [31:0]        drive_q8,
        input               soft_mode
    );
        reg signed [31:0] drv;
        reg signed [31:0] a;
        reg signed [31:0] y;
        reg               neg;
        reg [11:0]        d_clamped;
        begin
            d_clamped = (drive_q8 > 32'd2048) ? 12'd2048 : drive_q8[11:0];
            drv = ($signed({{16{x[15]}}, x}) * $signed({1'b0, d_clamped})) >>> 8;
            if (!soft_mode) begin
                apply_drive = clamp16(drv);
            end else begin
                neg = (drv < 32'sd0);
                a   = neg ? -drv : drv;
                if (a <= 32'sd16384) begin
                    y = a;
                end else if (a <= 32'sd49152) begin
                    y = 32'sd16384 + ((a - 32'sd16384) >>> 1);
                end else begin
                    y = 32'sd32767;
                end
                if (y > 32'sd32767) y = 32'sd32767;
                apply_drive = neg ? -y[15:0] : y[15:0];
            end
        end
    endfunction

    function automatic signed [15:0] apply_quantize(
        input signed [15:0] x,
        input [31:0]        bits
    );
        reg [4:0]  b_clamped;
        reg [4:0]  sh;
        reg signed [15:0] mask;
        begin
            if (bits < 32'd1)       b_clamped = 5'd1;
            else if (bits > 32'd16) b_clamped = 5'd16;
            else                    b_clamped = bits[4:0];
            sh = 5'd16 - b_clamped;
            mask = $signed(16'hFFFF << sh);
            apply_quantize = x & mask;
        end
    endfunction

    // Combinational next-sample DSP math
    wire        src_sel    = reg_ctrl_flags[0];
    wire        bypass_en  = reg_ctrl_flags[1];
    wire        wave_gate  = reg_ctrl_flags[2];
    wire [31:0] phase_inc  = reg_osc_freq_hz * 32'd89478;

    wire signed [15:0] osc_s = eval_osc(phase_acc[31:16], reg_osc_wave[1:0], wave_gate);
    wire signed [15:0] in_l  = src_sel ? $signed(s_axis_tdata[15:0])  : osc_s;
    wire signed [15:0] in_r  = src_sel ? $signed(s_axis_tdata[31:16]) : osc_s;

    // Stage 1: Drive / Saturation
    wire signed [15:0] s1_l = apply_drive(in_l, reg_drive, reg_soft_clip[0]);
    wire signed [15:0] s1_r = apply_drive(in_r, reg_drive, reg_soft_clip[0]);

    // Stage 2: 1-pole IIR LPF
    wire [8:0] alpha_c = (reg_lpf_alpha < 32'd1) ? 9'd1 :
                         (reg_lpf_alpha > 32'd256) ? 9'd256 : reg_lpf_alpha[8:0];
    wire signed [31:0] s1_l32 = {{16{s1_l[15]}}, s1_l};
    wire signed [31:0] s1_r32 = {{16{s1_r[15]}}, s1_r};
    wire signed [31:0] lpf_next_l = lpf_state_l + (($signed({1'b0, alpha_c}) * (s1_l32 - lpf_state_l)) >>> 8);
    wire signed [31:0] lpf_next_r = lpf_state_r + (($signed({1'b0, alpha_c}) * (s1_r32 - lpf_state_r)) >>> 8);
    wire signed [15:0] s2_l = clamp16(lpf_next_l);
    wire signed [15:0] s2_r = clamp16(lpf_next_r);

    // Stage 3: Bitcrusher
    wire [31:0] hold_c = (reg_bc_hold < 32'd1) ? 32'd1 :
                         (reg_bc_hold > 32'd32) ? 32'd32 : reg_bc_hold;
    wire        bc_take_new = (bc_cnt == 32'd0);
    wire signed [15:0] bc_q_l = apply_quantize(s2_l, reg_bc_bits);
    wire signed [15:0] bc_q_r = apply_quantize(s2_r, reg_bc_bits);
    wire signed [15:0] s3_l = bc_take_new ? bc_q_l : bc_hold_l;
    wire signed [15:0] s3_r = bc_take_new ? bc_q_r : bc_hold_r;

    // Stage 4: Delay (synchronous SDP BRAM read in Stage 1, RAW-bypass & mix in Stage 2)
    wire [13:0] dly_len_c   = (reg_dly_samples < 32'd1) ? 14'd1 :
                              (reg_dly_samples > 32'd16383) ? 14'd16383 : reg_dly_samples[13:0];
    wire [13:0] eff_wr_ptr  = p1_valid ? (dly_wr_ptr + 14'd1) : dly_wr_ptr;
    wire [14:0] eff_dly_cnt = (p1_valid && (dly_count < DELAY_BUF_DEPTH)) ? (dly_count + 15'd1) : dly_count;
    wire [13:0] dly_rd_addr = eff_wr_ptr - dly_len_c;

    wire [31:0] dly_raw = p1_dly_valid ? (p1_fwd_en ? p1_fwd_data : p1_bram_rdata) : 32'd0;
    wire signed [15:0] dly_l = $signed(dly_raw[15:0]);
    wire signed [15:0] dly_r = $signed(dly_raw[31:16]);

    wire [8:0] fb_c = (reg_dly_feedback > 32'd230) ? 9'd230 : reg_dly_feedback[8:0];
    wire signed [31:0] p1_s3_l32 = {{16{p1_s3_l[15]}}, p1_s3_l};
    wire signed [31:0] p1_s3_r32 = {{16{p1_s3_r[15]}}, p1_s3_r};
    wire signed [31:0] dly_l32   = {{16{dly_l[15]}}, dly_l};
    wire signed [31:0] dly_r32   = {{16{dly_r[15]}}, dly_r};
    wire signed [31:0] fb_sum_l  = p1_s3_l32 + ((dly_l32 * $signed({1'b0, fb_c})) >>> 8);
    wire signed [31:0] fb_sum_r  = p1_s3_r32 + ((dly_r32 * $signed({1'b0, fb_c})) >>> 8);
    wire signed [15:0] fb_wr_l   = clamp16(fb_sum_l);
    wire signed [15:0] fb_wr_r   = clamp16(fb_sum_r);

    wire [8:0] wet_c = (reg_dly_mix > 32'd256) ? 9'd256 : reg_dly_mix[8:0];
    wire [8:0] dry_c = 9'd256 - wet_c;
    wire signed [31:0] mix_l = ($signed({{16{p1_s3_l[15]}}, p1_s3_l}) * $signed({1'b0, dry_c}) +
                                $signed({{16{dly_l[15]}}, dly_l}) * $signed({1'b0, wet_c})) >>> 8;
    wire signed [31:0] mix_r = ($signed({{16{p1_s3_r[15]}}, p1_s3_r}) * $signed({1'b0, dry_c}) +
                                $signed({{16{dly_r[15]}}, dly_r}) * $signed({1'b0, wet_c})) >>> 8;
    wire signed [15:0] s4_l = clamp16(mix_l);
    wire signed [15:0] s4_r = clamp16(mix_r);

    // Stage 5: Master Gain + Non-destructive Bypass Mux (aligned with Stage 2 p1_in)
    wire [9:0] gain_c = (reg_master_gain > 32'd512) ? 10'd512 : reg_master_gain[9:0];
    wire signed [31:0] mg_l = ($signed({{16{s4_l[15]}}, s4_l}) * $signed({1'b0, gain_c})) >>> 8;
    wire signed [31:0] mg_r = ($signed({{16{s4_r[15]}}, s4_r}) * $signed({1'b0, gain_c})) >>> 8;
    wire signed [15:0] out_l = bypass_en ? p1_in_l : clamp16(mg_l);
    wire signed [15:0] out_r = bypass_en ? p1_in_r : clamp16(mg_r);

    // Dedicated synchronous BRAM access block (no async reset)
    always @(posedge clk) begin
        if (pipe_en && p1_valid) begin
            delay_mem[dly_wr_ptr] <= {fb_wr_r, fb_wr_l};
        end
        if (pipe_en && s_axis_tvalid) begin
            p1_bram_rdata <= delay_mem[dly_rd_addr];
        end
    end

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            reg_ctrl_flags   <= 32'h00000004; // Synth mode, BYPASS=0, WAVE_GATE=1
            reg_osc_wave     <= 32'd2;        // Sine
            reg_osc_freq_hz  <= 32'd220;      // A3
            reg_drive        <= 32'd256;      // 1.0x
            reg_lpf_alpha    <= 32'd256;      // Full open
            reg_bc_bits      <= 32'd16;       // Clean
            reg_bc_hold      <= 32'd1;        // Clean
            reg_dly_samples  <= 32'd1024;     // ~21ms
            reg_dly_feedback <= 32'd0;
            reg_dly_mix      <= 32'd0;
            reg_master_gain  <= 32'd200;      // ~0.78x
            reg_soft_clip    <= 32'd1;        // Soft saturation
            reg_src_wr_pos   <= 32'd0;
            reg_src_rd_pos   <= 32'd0;
            reg_frames_out   <= 32'd0;
            reg_xrun_cnt     <= 32'd0;
            reg_play_state   <= 32'd0;

            phase_acc     <= 32'd0;
            lpf_state_l   <= 32'sd0;
            lpf_state_r   <= 32'sd0;
            bc_cnt        <= 32'd0;
            bc_hold_l     <= 16'sd0;
            bc_hold_r     <= 16'sd0;

            p1_valid      <= 1'b0;
            p1_last       <= 1'b0;
            p1_in_l       <= 16'sd0;
            p1_in_r       <= 16'sd0;
            p1_s3_l       <= 16'sd0;
            p1_s3_r       <= 16'sd0;
            p1_dly_valid  <= 1'b0;
            p1_fwd_en     <= 1'b0;
            p1_fwd_data   <= 32'd0;

            dly_wr_ptr    <= 14'd0;
            dly_count     <= 15'd0;

            m_axis_tdata  <= 32'd0;
            m_axis_tvalid <= 1'b0;
            m_axis_tlast  <= 1'b0;
        end else begin
            if (w_en) begin
                case (addr)
                    ADDR_CTRL_FLAGS:     reg_ctrl_flags   <= w_data;
                    ADDR_OSC_WAVE:       reg_osc_wave     <= w_data;
                    ADDR_OSC_FREQ_HZ:    reg_osc_freq_hz  <= w_data;
                    ADDR_DRIVE:          reg_drive        <= w_data;
                    ADDR_LPF_ALPHA:      reg_lpf_alpha    <= w_data;
                    ADDR_BITCRUSH_BITS:  reg_bc_bits      <= w_data;
                    ADDR_BITCRUSH_HOLD:  reg_bc_hold      <= w_data;
                    ADDR_DELAY_SAMPLES:  reg_dly_samples  <= w_data;
                    ADDR_DELAY_FEEDBACK: reg_dly_feedback <= w_data;
                    ADDR_DELAY_MIX:      reg_dly_mix      <= w_data;
                    ADDR_MASTER_GAIN:    reg_master_gain  <= w_data;
                    ADDR_SOFT_CLIP:      reg_soft_clip    <= w_data;
                    ADDR_SRC_WR_POS:     reg_src_wr_pos   <= w_data;
                    ADDR_SRC_RD_POS:     reg_src_rd_pos   <= w_data;
                    ADDR_FRAMES_OUT:     reg_frames_out   <= w_data;
                    ADDR_XRUN_CNT:       reg_xrun_cnt     <= w_data;
                    ADDR_PLAY_STATE:     reg_play_state   <= w_data;
                    ADDR_RESET_DSP:      ; // Handled exclusively by do_reset below
                    default: ;
                endcase
            end

            if (do_reset) begin
                // Priority synchronous clear (s_axis_tready=0 on this cycle)
                phase_acc     <= 32'd0;
                lpf_state_l   <= 32'sd0;
                lpf_state_r   <= 32'sd0;
                bc_cnt        <= 32'd0;
                bc_hold_l     <= 16'sd0;
                bc_hold_r     <= 16'sd0;
                p1_valid      <= 1'b0;
                p1_last       <= 1'b0;
                p1_dly_valid  <= 1'b0;
                p1_fwd_en     <= 1'b0;
                p1_fwd_data   <= 32'd0;
                dly_wr_ptr    <= 14'd0;
                dly_count     <= 15'd0;
                m_axis_tvalid <= 1'b0;
                m_axis_tlast  <= 1'b0;
            end else if (pipe_en) begin
                // Stage 2: consume p1_valid into Delay write + Master Gain + m_axis
                if (p1_valid) begin
                    dly_wr_ptr <= dly_wr_ptr + 14'd1;
                    if (dly_count < DELAY_BUF_DEPTH) begin
                        dly_count <= dly_count + 15'd1;
                    end
                    m_axis_tdata  <= {out_r, out_l};
                    m_axis_tvalid <= 1'b1;
                    m_axis_tlast  <= p1_last;
                end else begin
                    m_axis_tvalid <= 1'b0;
                    m_axis_tlast  <= 1'b0;
                end

                // Stage 1: accept new s_axis beat into Drive/LPF/Bitcrusher + BRAM read address
                if (s_axis_tvalid) begin
                    if (!src_sel) begin
                        phase_acc <= phase_acc + phase_inc;
                    end
                    lpf_state_l <= lpf_next_l;
                    lpf_state_r <= lpf_next_r;
                    if (bc_take_new) begin
                        bc_hold_l <= bc_q_l;
                        bc_hold_r <= bc_q_r;
                        bc_cnt    <= (hold_c > 32'd1) ? (hold_c - 32'd1) : 32'd0;
                    end else begin
                        bc_cnt <= bc_cnt - 32'd1;
                    end
                    p1_valid     <= 1'b1;
                    p1_last      <= s_axis_tlast;
                    p1_in_l      <= in_l;
                    p1_in_r      <= in_r;
                    p1_s3_l      <= s3_l;
                    p1_s3_r      <= s3_r;
                    p1_dly_valid <= ({1'b0, dly_len_c} <= eff_dly_cnt);
                    p1_fwd_en    <= p1_valid && (dly_rd_addr == dly_wr_ptr);
                    p1_fwd_data  <= {fb_wr_r, fb_wr_l};
                end else begin
                    p1_valid     <= 1'b0;
                    p1_last      <= 1'b0;
                    p1_dly_valid <= 1'b0;
                    p1_fwd_en    <= 1'b0;
                end
            end
        end
    end
endmodule
