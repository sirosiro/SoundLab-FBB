#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <sound/asound.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

/* UIO / u-dma-buf device names (discovered dynamically via sysfs) */
#define UIO_GPIO_NAME     "gpio0"
#define UIO_DMA_NAME      "axi_dma0"
#define UIO_CTRL_NAME     "dsp_ctrl0"
#define UDMABUF_SRC_DEV   "udmabuf0"
#define UDMABUF_DST_DEV   "udmabuf1"
#define ALSA_DEV_PATH     "/dev/snd/pcmC0D0p"

/* dsp_ctrl0 Register Offsets (matching config.gtr) */
#define REG_CTRL_FLAGS     0x00u
#define REG_OSC_WAVE       0x04u
#define REG_OSC_FREQ_HZ    0x08u
#define REG_DRIVE          0x0Cu
#define REG_LPF_ALPHA      0x10u
#define REG_BITCRUSH_BITS  0x14u
#define REG_BITCRUSH_HOLD  0x18u
#define REG_DELAY_SAMPLES  0x1Cu
#define REG_DELAY_FEEDBACK 0x20u
#define REG_DELAY_MIX      0x24u
#define REG_MASTER_GAIN    0x28u
#define REG_SOFT_CLIP      0x2Cu
#define REG_SRC_WR_POS     0x30u
#define REG_SRC_RD_POS     0x34u
#define REG_FRAMES_OUT     0x38u
#define REG_XRUN_CNT       0x3Cu
#define REG_PLAY_STATE     0x40u
#define REG_RESET_DSP      0x44u

#define FLAG_SRC_SELECT    (1u << 0)
#define FLAG_BYPASS        (1u << 1)
#define FLAG_WAVE_GATE     (1u << 2)
#define FLAG_EXT_PAUSE     (1u << 3)

/* PG021 AXI DMA Simple-Mode Register Offsets */
#define MM2S_DMACR      0x00u
#define MM2S_DMASR      0x04u
#define MM2S_SA         0x18u
#define MM2S_LENGTH     0x28u
#define S2MM_DMACR      0x30u
#define S2MM_DMASR      0x34u
#define S2MM_DA         0x48u
#define S2MM_LENGTH     0x58u

#define DMACR_RS        (1u << 0)
#define DMACR_RESET     (1u << 2)
#define DMACR_IOC_IRQEN (1u << 12)
#define DMASR_IDLE      (1u << 1)
#define DMASR_INT_ERR   (1u << 4)
#define DMASR_DEC_ERR   (1u << 6)
#define DMASR_IOC_IRQ   (1u << 12)
#define DMASR_ERR_MASK  (DMASR_INT_ERR | DMASR_DEC_ERR)
#define DMASR_IRQ_MASK  0x7000u

/* Linux u-dma-buf DMA directions */
#define DMA_BIDIRECTIONAL 0u
#define DMA_TO_DEVICE     1u
#define DMA_FROM_DEVICE   2u

/* Audio Stream Constants */
#define SAMPLE_RATE       48000u
#define CHANNELS          2u
#define PERIOD_FRAMES     512u
#define FRAME_BYTES       4u /* S16_LE stereo */
#define PERIOD_BYTES      (PERIOD_FRAMES * FRAME_BYTES)
#define SRC_RING_FRAMES   16384u
#define TARGET_QUEUE_FRAMES (PERIOD_FRAMES * 4u)
#define DELAY_BUF_DEPTH   16384u
#define PHASE_MULT        89478u

/* Optional HDMI oscilloscope preview & F-BB abstract telemetry contract */
#define HDMI_BMP_PATH       "/tmp/hdmi_output.bmp"
#define HDMI_BMP_TMP        "/tmp/hdmi_output.bmp.tmp"
#define TELEMETRY_JSON_PATH "/tmp/fbb_scenario_telemetry.json"
#define TELEMETRY_JSON_TMP  "/tmp/fbb_scenario_telemetry.json.tmp"
#define HDMI_W              256
#define HDMI_H              256

static volatile sig_atomic_t g_running = 1;
static uint32_t g_src_phys = 0u;
static uint32_t g_dst_phys = 0u;
static size_t   g_src_size = 0u;
static size_t   g_dst_size = 0u;

static void handle_sig(int sig) {
    (void)sig;
    g_running = 0;
}

static inline void mmio_write(volatile uint32_t *base, uint32_t off, uint32_t val) {
    __sync_synchronize();
    base[off / 4u] = val;
    __sync_synchronize();
}

static inline uint32_t mmio_read(volatile uint32_t *base, uint32_t off) {
    __sync_synchronize();
    uint32_t val = base[off / 4u];
    __sync_synchronize();
    return val;
}

/* Sysfs helpers (100% real-hardware Linux ABI) */
static int read_text_file(const char *path, char *buf, size_t len) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    ssize_t n = read(fd, buf, len - 1u);
    close(fd);
    if (n <= 0) return -1;
    buf[n] = '\0';
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r' || buf[n - 1] == ' ')) {
        buf[--n] = '\0';
    }
    return 0;
}

static int read_hex_file(const char *path, uint64_t *out) {
    char buf[64];
    if (read_text_file(path, buf, sizeof(buf)) != 0) return -1;
    char *end = NULL;
    errno = 0;
    unsigned long long val = strtoull(buf, &end, 0);
    if (errno != 0 || end == buf) return -1;
    *out = (uint64_t)val;
    return 0;
}

static int write_u64_file(const char *path, uint64_t val) {
    int fd = open(path, O_WRONLY);
    if (fd < 0) return -1;
    char buf[32];
    int len = snprintf(buf, sizeof(buf), "%llu", (unsigned long long)val);
    ssize_t n = write(fd, buf, (size_t)len);
    close(fd);
    return (n == len) ? 0 : -1;
}

static int discover_uio(const char *target_name, char *dev_path, size_t dev_len, size_t *map_size) {
    DIR *dir = opendir("/sys/class/uio");
    if (!dir) return -1;
    struct dirent *ent;
    int found = -1;
    while ((ent = readdir(dir)) != NULL) {
        if (strncmp(ent->d_name, "uio", 3) != 0) continue;
        char path[320], name[64];
        snprintf(path, sizeof(path), "/sys/class/uio/%s/name", ent->d_name);
        if (read_text_file(path, name, sizeof(name)) != 0) continue;
        if (strcmp(name, target_name) == 0) {
            uint64_t sz = 0x1000u;
            snprintf(path, sizeof(path), "/sys/class/uio/%s/maps/map0/size", ent->d_name);
            (void)read_hex_file(path, &sz);
            snprintf(dev_path, dev_len, "/dev/%s", ent->d_name);
            *map_size = (size_t)sz;
            found = 0;
            break;
        }
    }
    closedir(dir);
    return found;
}

static int open_uio_mmio(const char *target_name, volatile uint32_t **out_ptr, size_t *out_size, int *out_fd) {
    char dev_path[64];
    size_t sz = 0;
    if (discover_uio(target_name, dev_path, sizeof(dev_path), &sz) != 0) {
        fprintf(stderr, "[ERROR] UIO device '%s' not found via /sys/class/uio\n", target_name);
        return -1;
    }
    int fd = open(dev_path, O_RDWR | O_SYNC);
    if (fd < 0) {
        fprintf(stderr, "[ERROR] open(%s) failed: %s\n", dev_path, strerror(errno));
        return -1;
    }
    void *ptr = mmap(NULL, sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        fprintf(stderr, "[ERROR] mmap(%s, %zu) failed: %s\n", dev_path, sz, strerror(errno));
        close(fd);
        return -1;
    }
    *out_ptr = (volatile uint32_t *)ptr;
    *out_size = sz;
    *out_fd = fd;
    return 0;
}

static int open_udmabuf(const char *dev_name, uint8_t **out_ptr, uint32_t *out_phys, size_t *out_size, int *out_fd) {
    char path[128];
    uint64_t phys = 0, sz = 0;
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/phys_addr", dev_name);
    if (read_hex_file(path, &phys) != 0) {
        fprintf(stderr, "[ERROR] Failed to read %s\n", path);
        return -1;
    }
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/size", dev_name);
    if (read_hex_file(path, &sz) != 0 || sz == 0) {
        fprintf(stderr, "[ERROR] Failed to read %s\n", path);
        return -1;
    }
    snprintf(path, sizeof(path), "/dev/%s", dev_name);
    /* Open without O_SYNC so cache sync protocol checks remain active */
    int fd = open(path, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "[ERROR] open(%s) failed: %s\n", path, strerror(errno));
        return -1;
    }
    void *ptr = mmap(NULL, (size_t)sz, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        fprintf(stderr, "[ERROR] mmap(%s, %llu) failed: %s\n", path, (unsigned long long)sz, strerror(errno));
        close(fd);
        return -1;
    }
    *out_ptr = (uint8_t *)ptr;
    *out_phys = (uint32_t)phys;
    *out_size = (size_t)sz;
    *out_fd = fd;
    return 0;
}

static int udmabuf_sync(const char *dev_name, bool for_cpu, uint64_t off, uint64_t len, uint32_t dir) {
    char path[128];
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/sync_offset", dev_name);
    if (write_u64_file(path, off) != 0) return -1;
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/sync_size", dev_name);
    if (write_u64_file(path, len) != 0) return -1;
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/sync_direction", dev_name);
    if (write_u64_file(path, (uint64_t)dir) != 0) return -1;
    snprintf(path, sizeof(path), "/sys/class/u-dma-buf/%s/%s", dev_name,
             for_cpu ? "sync_for_cpu" : "sync_for_device");
    return write_u64_file(path, 1u);
}

static void clear_dma_irq_if_set(volatile uint32_t *dma, uint32_t sr_off) {
    uint32_t sr = mmio_read(dma, sr_off);
    uint32_t pending = sr & DMASR_IRQ_MASK;
    if (pending != 0u) {
        mmio_write(dma, sr_off, pending);
        for (int i = 0; i < 100; i++) {
            usleep(100);
            if ((mmio_read(dma, sr_off) & pending) == 0u) break;
        }
    }
}

/* PG021 AXI DMA Simple-Mode Transfer (with explicit u-dma-buf cache sync) */
static int run_audio_dma(volatile uint32_t *dma, uint32_t src_off, uint32_t dst_off, uint32_t len_bytes) {
    if (udmabuf_sync(UDMABUF_SRC_DEV, false, src_off, len_bytes, DMA_TO_DEVICE) != 0) return -1;

    /* Soft reset ensures clean PG021 idle state and resets channel length latches */
    mmio_write(dma, MM2S_DMACR, DMACR_RESET);
    for (int i = 0; i < 200; i++) {
        uint32_t ms = mmio_read(dma, MM2S_DMASR);
        uint32_t ss = mmio_read(dma, S2MM_DMASR);
        if (((mmio_read(dma, MM2S_DMACR) | mmio_read(dma, S2MM_DMACR)) & DMACR_RESET) == 0 &&
            (ms & DMASR_IDLE) && (ss & DMASR_IDLE) &&
            ((ms | ss) & (DMASR_IRQ_MASK | DMASR_ERR_MASK)) == 0 &&
            mmio_read(dma, MM2S_LENGTH) == 0 && mmio_read(dma, S2MM_LENGTH) == 0) break;
        usleep(100);
    }

    mmio_write(dma, S2MM_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, MM2S_DMACR, DMACR_RS | DMACR_IOC_IRQEN);
    mmio_write(dma, S2MM_DA, g_dst_phys + dst_off);
    mmio_write(dma, S2MM_LENGTH, len_bytes);
    mmio_write(dma, MM2S_SA, g_src_phys + src_off);
    mmio_write(dma, MM2S_LENGTH, len_bytes);

    int ok = 0;
    for (int i = 0; i < 10000; i++) {
        uint32_t sr = mmio_read(dma, S2MM_DMASR);
        if (sr & DMASR_ERR_MASK) {
            fprintf(stderr, "[ERROR] AXI DMA S2MM error: 0x%08X\n", sr);
            return -1;
        }
        if ((sr & DMASR_IDLE) && (sr & DMASR_IOC_IRQ)) {
            ok = 1;
            break;
        }
        usleep(100);
    }
    clear_dma_irq_if_set(dma, S2MM_DMASR);
    clear_dma_irq_if_set(dma, MM2S_DMASR);
    if (!ok) {
        fprintf(stderr, "[ERROR] AXI DMA S2MM timeout (mm2s_sr=0x%08X s2mm_sr=0x%08X)\n",
                mmio_read(dma, MM2S_DMASR), mmio_read(dma, S2MM_DMASR));
        return -1;
    }
    if (udmabuf_sync(UDMABUF_DST_DEV, true, dst_off, len_bytes, DMA_FROM_DEVICE) != 0) return -1;
    return 0;
}

static void reset_dsp_rtl(volatile uint32_t *ctrl) {
    mmio_write(ctrl, REG_RESET_DSP, 1u);
    for (int i = 0; i < 100; i++) {
        usleep(200);
        if (mmio_read(ctrl, REG_RESET_DSP) == 0u) break;
    }
    usleep(1000);
}

/* ============================================================================
 * Minimal ALSA PCM helpers (direct <sound/asound.h> kernel ABI)
 * ============================================================================ */
static void mask_set(struct snd_mask *m, unsigned int bit) {
    memset(m, 0, sizeof(*m));
    m->bits[bit / 32u] = 1u << (bit % 32u);
}

static void interval_set(struct snd_interval *iv, unsigned int val) {
    memset(iv, 0, sizeof(*iv));
    iv->min = val;
    iv->max = val;
    iv->integer = 1;
}

static int alsa_open_and_prepare(void) {
    int fd = open(ALSA_DEV_PATH, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "[ERROR] open(%s) failed: %s\n", ALSA_DEV_PATH, strerror(errno));
        return -1;
    }

    struct snd_pcm_hw_params hw;
    memset(&hw, 0, sizeof(hw));
    mask_set(&hw.masks[SNDRV_PCM_HW_PARAM_ACCESS - SNDRV_PCM_HW_PARAM_FIRST_MASK],
             SNDRV_PCM_ACCESS_RW_INTERLEAVED);
    mask_set(&hw.masks[SNDRV_PCM_HW_PARAM_FORMAT - SNDRV_PCM_HW_PARAM_FIRST_MASK],
             SNDRV_PCM_FORMAT_S16_LE);
    interval_set(&hw.intervals[SNDRV_PCM_HW_PARAM_CHANNELS - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], CHANNELS);
    interval_set(&hw.intervals[SNDRV_PCM_HW_PARAM_RATE - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], SAMPLE_RATE);
    interval_set(&hw.intervals[SNDRV_PCM_HW_PARAM_PERIOD_SIZE - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], PERIOD_FRAMES);
    interval_set(&hw.intervals[SNDRV_PCM_HW_PARAM_PERIODS - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], 4u);
    interval_set(&hw.intervals[SNDRV_PCM_HW_PARAM_BUFFER_SIZE - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL], PERIOD_FRAMES * 4u);
    if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &hw) < 0) {
        fprintf(stderr, "[ERROR] SNDRV_PCM_IOCTL_HW_PARAMS failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }

    struct snd_pcm_sw_params sw;
    memset(&sw, 0, sizeof(sw));
    sw.period_step = 1;
    sw.avail_min = PERIOD_FRAMES;
    sw.start_threshold = PERIOD_FRAMES;
    sw.stop_threshold = PERIOD_FRAMES * 4u;
    if (ioctl(fd, SNDRV_PCM_IOCTL_SW_PARAMS, &sw) < 0) {
        fprintf(stderr, "[ERROR] SNDRV_PCM_IOCTL_SW_PARAMS failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }
    if (ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) < 0) {
        fprintf(stderr, "[ERROR] SNDRV_PCM_IOCTL_PREPARE failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }
    return fd;
}

static int alsa_write_frames(int fd, const void *buf, snd_pcm_uframes_t frames, bool *out_xrun) {
    const uint8_t *p = (const uint8_t *)buf;
    snd_pcm_uframes_t remaining = frames;
    int retries = 0;

    while (remaining > 0u) {
        struct snd_xferi x;
        memset(&x, 0, sizeof(x));
        x.buf = (void *)p;
        x.frames = remaining;
        if (ioctl(fd, SNDRV_PCM_IOCTL_WRITEI_FRAMES, &x) < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (errno == EPIPE) {
                if (out_xrun) *out_xrun = true;
                if (++retries > 3 || ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) < 0) {
                    return -1;
                }
                continue;
            }
            if (errno == ESTRPIPE) {
                if (++retries > 3) return -1;
                if (ioctl(fd, SNDRV_PCM_IOCTL_RESUME) < 0 &&
                    ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) < 0) {
                    return -1;
                }
                continue;
            }
            return -1;
        }
        if (x.result <= 0) {
            return -1;
        }
        snd_pcm_uframes_t written = (snd_pcm_uframes_t)x.result;
        if (written > remaining) written = remaining;
        p += written * FRAME_BYTES;
        remaining -= written;
    }
    return 0;
}

/* ============================================================================
 * Bit-exact C Reference Model (matching vfpga_top.v 1:1)
 * ============================================================================ */
static const int16_t SINE_LUT[64] = {
        0,   393,   785,  1177,  1568,  1959,  2348,  2735,
     3121,  3506,  3888,  4267,  4645,  5019,  5390,  5758,
     6123,  6484,  6841,  7194,  7542,  7886,  8226,  8560,
     8889,  9213,  9531,  9844, 10150, 10451, 10745, 11033,
    11314, 11588, 11855, 12115, 12368, 12614, 12851, 13081,
    13304, 13518, 13724, 13921, 14111, 14292, 14464, 14627,
    14782, 14928, 15065, 15192, 15311, 15420, 15521, 15611,
    15693, 15764, 15827, 15880, 15923, 15957, 15981, 15995,
};

static inline int32_t ashr8(int64_t v) {
    return (int32_t)(v >= 0 ? (v >> 8) : ~((~v) >> 8));
}

static inline int16_t clamp16(int32_t x) {
    if (x > 32767) return 32767;
    if (x < -32767) return -32767;
    return (int16_t)x;
}

static int16_t ref_eval_osc(uint32_t ph, uint32_t wave, bool gate) {
    if (!gate) return 0;
    switch (wave & 3u) {
        case 0: {
            int16_t s = (int16_t)(ph >> 16);
            return (int16_t)(s >= 0 ? (s >> 1) : ~((~s) >> 1));
        }
        case 1:
            return (ph & 0x80000000u) ? -12000 : 12000;
        case 2: {
            uint32_t quad = (ph >> 30) & 3u;
            uint32_t idx  = (ph >> 24) & 63u;
            if (quad == 0) return SINE_LUT[idx];
            if (quad == 1) return (idx == 0) ? 16000 : SINE_LUT[64u - idx];
            if (quad == 2) return (int16_t)(-SINE_LUT[idx]);
            return (int16_t)(-((idx == 0) ? 16000 : SINE_LUT[64u - idx]));
        }
        default: {
            uint16_t raw = (uint16_t)((ph >> 16) & 0x7FFFu);
            uint16_t tri_u = (ph & 0x80000000u) ? (uint16_t)((~raw) & 0x7FFFu) : raw;
            return (int16_t)((int32_t)tri_u - 16384);
        }
    }
}

static int16_t ref_apply_drive(int16_t x, uint32_t drive_q8, bool soft_mode) {
    uint32_t d = drive_q8 > 2048u ? 2048u : drive_q8;
    int32_t drv = ashr8((int64_t)x * (int64_t)d);
    if (!soft_mode) return clamp16(drv);
    bool neg = (drv < 0);
    int32_t a = neg ? -drv : drv;
    int32_t y;
    if (a <= 16384) y = a;
    else if (a <= 49152) y = 16384 + ((a - 16384) >> 1);
    else y = 32767;
    if (y > 32767) y = 32767;
    return (int16_t)(neg ? -y : y);
}

static int16_t ref_quantize(int16_t x, uint32_t bits) {
    if (bits < 1u) bits = 1u;
    if (bits > 16u) bits = 16u;
    uint32_t sh = 16u - bits;
    uint16_t mask = (uint16_t)(0xFFFFu << sh);
    return (int16_t)((uint16_t)x & mask);
}

typedef struct {
    uint32_t ctrl_flags;
    uint32_t osc_wave;
    uint32_t osc_freq_hz;
    uint32_t drive;
    uint32_t lpf_alpha;
    uint32_t bc_bits;
    uint32_t bc_hold;
    uint32_t dly_samples;
    uint32_t dly_feedback;
    uint32_t dly_mix;
    uint32_t master_gain;
    uint32_t soft_clip;
} DspCfg;

typedef struct {
    uint32_t phase;
    int32_t  lpf_l, lpf_r;
    uint32_t bc_cnt;
    int16_t  bc_hold_l, bc_hold_r;
    uint32_t dly_mem[DELAY_BUF_DEPTH];
    uint32_t dly_wr_ptr;
    uint32_t dly_count;
} RefDspState;

static void ref_reset(RefDspState *st) {
    memset(st, 0, sizeof(*st));
}

static uint32_t ref_step(RefDspState *st, const DspCfg *cfg, uint32_t in_word) {
    bool src_sel   = (cfg->ctrl_flags & FLAG_SRC_SELECT) != 0;
    bool bypass_en = (cfg->ctrl_flags & FLAG_BYPASS) != 0;
    bool wave_gate = (cfg->ctrl_flags & FLAG_WAVE_GATE) != 0;

    int16_t osc_s = ref_eval_osc(st->phase, cfg->osc_wave, wave_gate);
    int16_t in_l = src_sel ? (int16_t)(in_word & 0xFFFFu) : osc_s;
    int16_t in_r = src_sel ? (int16_t)((in_word >> 16) & 0xFFFFu) : osc_s;

    int16_t s1_l = ref_apply_drive(in_l, cfg->drive, (cfg->soft_clip & 1u) != 0);
    int16_t s1_r = ref_apply_drive(in_r, cfg->drive, (cfg->soft_clip & 1u) != 0);

    uint32_t alpha = cfg->lpf_alpha < 1u ? 1u : (cfg->lpf_alpha > 256u ? 256u : cfg->lpf_alpha);
    int32_t lpf_next_l = st->lpf_l + ashr8((int64_t)alpha * ((int64_t)s1_l - st->lpf_l));
    int32_t lpf_next_r = st->lpf_r + ashr8((int64_t)alpha * ((int64_t)s1_r - st->lpf_r));
    int16_t s2_l = clamp16(lpf_next_l);
    int16_t s2_r = clamp16(lpf_next_r);

    uint32_t hold = cfg->bc_hold < 1u ? 1u : (cfg->bc_hold > 32u ? 32u : cfg->bc_hold);
    bool take = (st->bc_cnt == 0);
    int16_t bc_q_l = ref_quantize(s2_l, cfg->bc_bits);
    int16_t bc_q_r = ref_quantize(s2_r, cfg->bc_bits);
    int16_t s3_l = take ? bc_q_l : st->bc_hold_l;
    int16_t s3_r = take ? bc_q_r : st->bc_hold_r;

    uint32_t dly_len = cfg->dly_samples < 1u ? 1u : (cfg->dly_samples > 16383u ? 16383u : cfg->dly_samples);
    uint32_t rd_ptr = (st->dly_wr_ptr - dly_len) & 0x3FFFu;
    uint32_t dly_raw = (dly_len <= st->dly_count) ? st->dly_mem[rd_ptr] : 0u;
    int16_t dly_l = (int16_t)(dly_raw & 0xFFFFu);
    int16_t dly_r = (int16_t)((dly_raw >> 16) & 0xFFFFu);

    uint32_t fb = cfg->dly_feedback > 230u ? 230u : cfg->dly_feedback;
    int16_t fb_wr_l = clamp16((int32_t)s3_l + ashr8((int64_t)dly_l * (int64_t)fb));
    int16_t fb_wr_r = clamp16((int32_t)s3_r + ashr8((int64_t)dly_r * (int64_t)fb));

    uint32_t wet = cfg->dly_mix > 256u ? 256u : cfg->dly_mix;
    uint32_t dry = 256u - wet;
    int16_t s4_l = clamp16(ashr8((int64_t)s3_l * dry + (int64_t)dly_l * wet));
    int16_t s4_r = clamp16(ashr8((int64_t)s3_r * dry + (int64_t)dly_r * wet));

    uint32_t gain = cfg->master_gain > 512u ? 512u : cfg->master_gain;
    int16_t out_l = bypass_en ? in_l : clamp16(ashr8((int64_t)s4_l * gain));
    int16_t out_r = bypass_en ? in_r : clamp16(ashr8((int64_t)s4_r * gain));

    if (!src_sel) st->phase += cfg->osc_freq_hz * PHASE_MULT;
    st->lpf_l = lpf_next_l;
    st->lpf_r = lpf_next_r;
    if (take) {
        st->bc_hold_l = bc_q_l;
        st->bc_hold_r = bc_q_r;
        st->bc_cnt = (hold > 1u) ? (hold - 1u) : 0u;
    } else {
        st->bc_cnt -= 1u;
    }
    st->dly_mem[st->dly_wr_ptr] = ((uint32_t)(uint16_t)fb_wr_r << 16) | (uint16_t)fb_wr_l;
    st->dly_wr_ptr = (st->dly_wr_ptr + 1u) & 0x3FFFu;
    if (st->dly_count < DELAY_BUF_DEPTH) st->dly_count += 1u;

    return ((uint32_t)(uint16_t)out_r << 16) | (uint16_t)out_l;
}

static void apply_dsp_cfg(volatile uint32_t *ctrl, const DspCfg *c) {
    mmio_write(ctrl, REG_CTRL_FLAGS, c->ctrl_flags);
    mmio_write(ctrl, REG_OSC_WAVE, c->osc_wave);
    mmio_write(ctrl, REG_OSC_FREQ_HZ, c->osc_freq_hz);
    mmio_write(ctrl, REG_DRIVE, c->drive);
    mmio_write(ctrl, REG_LPF_ALPHA, c->lpf_alpha);
    mmio_write(ctrl, REG_BITCRUSH_BITS, c->bc_bits);
    mmio_write(ctrl, REG_BITCRUSH_HOLD, c->bc_hold);
    mmio_write(ctrl, REG_DELAY_SAMPLES, c->dly_samples);
    mmio_write(ctrl, REG_DELAY_FEEDBACK, c->dly_feedback);
    mmio_write(ctrl, REG_DELAY_MIX, c->dly_mix);
    mmio_write(ctrl, REG_MASTER_GAIN, c->master_gain);
    mmio_write(ctrl, REG_SOFT_CLIP, c->soft_clip);
}

static void fill_test_tone(uint32_t *buf, size_t frames, double freq_l, double freq_r, double amp) {
    for (size_t i = 0; i < frames; i++) {
        int16_t l = (int16_t)(amp * sin(2.0 * 3.14159265358979323846 * freq_l * (double)i / (double)SAMPLE_RATE));
        int16_t r = (int16_t)(amp * sin(2.0 * 3.14159265358979323846 * freq_r * (double)i / (double)SAMPLE_RATE));
        buf[i] = ((uint32_t)(uint16_t)r << 16) | (uint16_t)l;
    }
}

static int compare_buffers(const char *label, const uint32_t *got, const uint32_t *exp, size_t frames) {
    for (size_t i = 0; i < frames; i++) {
        if (got[i] != exp[i]) {
            fprintf(stderr, "[FAIL] %s mismatch at frame %zu: got=0x%08X exp=0x%08X\n",
                    label, i, got[i], exp[i]);
            return -1;
        }
    }
    return 0;
}

static int check_cache_violations(void) {
    FILE *fp = fopen("/tmp/fbb_protocol_violations.log", "r");
    if (!fp) return 0;
    char line[512];
    int count = 0;
    while (fgets(line, sizeof(line), fp)) {
        if (strstr(line, "UDMABUF_CACHE_VIOLATION")) count++;
    }
    fclose(fp);
    return count;
}

static int run_batch_tests(volatile uint32_t *dma, volatile uint32_t *ctrl,
                           uint8_t *src_buf, uint8_t *dst_buf) {
    static RefDspState ref;
    uint32_t *src = (uint32_t *)src_buf;
    uint32_t *dst = (uint32_t *)dst_buf;
    uint32_t exp[PERIOD_FRAMES];
    DspCfg cfg;

    /* Test 1: Non-destructive BYPASS bit-exact match */
    cfg = (DspCfg){
        .ctrl_flags = FLAG_SRC_SELECT | FLAG_BYPASS,
        .osc_wave = 0, .osc_freq_hz = 440,
        .drive = 1500, .lpf_alpha = 16, .bc_bits = 4, .bc_hold = 6,
        .dly_samples = 200, .dly_feedback = 180, .dly_mix = 200,
        .master_gain = 400, .soft_clip = 1
    };
    reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
    fill_test_tone(src, PERIOD_FRAMES, 440.0, 660.0, 20000.0);
    for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, src[i]);
    if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
    if (compare_buffers("Test 1 (Bypass)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    printf("[PASS] Test 1: Non-destructive BYPASS bit-exact round-trip (%u frames)\n", PERIOD_FRAMES);

    /* Test 2: Drive / Saturation (soft clip & hard clip) */
    for (int mode = 0; mode < 2; mode++) {
        cfg = (DspCfg){
            .ctrl_flags = FLAG_SRC_SELECT,
            .osc_wave = 0, .osc_freq_hz = 440,
            .drive = 1024, .lpf_alpha = 256, .bc_bits = 16, .bc_hold = 1,
            .dly_samples = 100, .dly_feedback = 0, .dly_mix = 0,
            .master_gain = 256, .soft_clip = (uint32_t)mode
        };
        reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
        fill_test_tone(src, PERIOD_FRAMES, 330.0, 550.0, 28000.0);
        for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, src[i]);
        if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
        if (compare_buffers(mode ? "Test 2 (Soft Clip)" : "Test 2 (Hard Clip)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    }
    printf("[PASS] Test 2: Drive/Saturation (hard + soft knee) bit-exact match\n");

    /* Test 3: 1-pole IIR LPF */
    cfg = (DspCfg){
        .ctrl_flags = FLAG_SRC_SELECT,
        .osc_wave = 0, .osc_freq_hz = 440,
        .drive = 256, .lpf_alpha = 32, .bc_bits = 16, .bc_hold = 1,
        .dly_samples = 100, .dly_feedback = 0, .dly_mix = 0,
        .master_gain = 256, .soft_clip = 0
    };
    reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
    for (size_t i = 0; i < PERIOD_FRAMES; i++) {
        int16_t v = (i < 64) ? 20000 : ((i % 2) ? -12000 : 12000);
        src[i] = ((uint32_t)(uint16_t)(-v) << 16) | (uint16_t)v;
        exp[i] = ref_step(&ref, &cfg, src[i]);
    }
    if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
    if (compare_buffers("Test 3 (LPF)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    printf("[PASS] Test 3: 1-pole fixed-point LPF bit-exact match\n");

    /* Test 4: Bitcrusher (bit depth + sample-and-hold) */
    cfg = (DspCfg){
        .ctrl_flags = FLAG_SRC_SELECT,
        .osc_wave = 0, .osc_freq_hz = 440,
        .drive = 256, .lpf_alpha = 256, .bc_bits = 6, .bc_hold = 5,
        .dly_samples = 100, .dly_feedback = 0, .dly_mix = 0,
        .master_gain = 256, .soft_clip = 0
    };
    reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
    fill_test_tone(src, PERIOD_FRAMES, 880.0, 1320.0, 22000.0);
    for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, src[i]);
    if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
    if (compare_buffers("Test 4 (Bitcrusher)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    printf("[PASS] Test 4: Bitcrusher (6-bit, hold=5) bit-exact match\n");

    /* Test 5: Delay ring buffer + bipolar feedback + mix + RESET_DSP */
    cfg = (DspCfg){
        .ctrl_flags = FLAG_SRC_SELECT,
        .osc_wave = 0, .osc_freq_hz = 440,
        .drive = 256, .lpf_alpha = 256, .bc_bits = 16, .bc_hold = 1,
        .dly_samples = 128, .dly_feedback = 160, .dly_mix = 128,
        .master_gain = 256, .soft_clip = 0
    };
    reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
    fill_test_tone(src, PERIOD_FRAMES, 220.0, 330.0, 18000.0);
    src[0] = ((uint32_t)(uint16_t)(int16_t)-24000 << 16) | (uint16_t)24000;
    src[1] = ((uint32_t)(uint16_t)24000 << 16) | (uint16_t)(int16_t)-24000;
    for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, src[i]);
    if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
    if (compare_buffers("Test 5 (Delay)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    /* Verify RESET_DSP clears echo tail immediately */
    reset_dsp_rtl(ctrl); ref_reset(&ref);
    memset(src, 0, PERIOD_BYTES);
    for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, src[i]);
    if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) return 1;
    if (compare_buffers("Test 5 (Delay post-reset)", dst, exp, PERIOD_FRAMES) != 0) return 1;
    printf("[PASS] Test 5: Delay (len=128, fb=160, mix=128) + RESET_DSP bit-exact match\n");

    /* Test 6: Built-in Synth waveforms (Saw/Square/Sine/Triangle) + ALSA playback */
    int alsa_fd = alsa_open_and_prepare();
    if (alsa_fd < 0) return 1;
    uint32_t total_sent = 0;
    for (uint32_t w = 0; w < 4u; w++) {
        cfg = (DspCfg){
            .ctrl_flags = FLAG_WAVE_GATE,
            .osc_wave = w, .osc_freq_hz = 220u + w * 110u,
            .drive = 320, .lpf_alpha = 200, .bc_bits = 16, .bc_hold = 1,
            .dly_samples = 256, .dly_feedback = 64, .dly_mix = 64,
            .master_gain = 200, .soft_clip = 1
        };
        reset_dsp_rtl(ctrl); ref_reset(&ref); apply_dsp_cfg(ctrl, &cfg);
        memset(src, 0, PERIOD_BYTES);
        for (size_t i = 0; i < PERIOD_FRAMES; i++) exp[i] = ref_step(&ref, &cfg, 0u);
        if (run_audio_dma(dma, 0u, 0u, PERIOD_BYTES) != 0) { close(alsa_fd); return 1; }
        if (compare_buffers("Test 6 (Built-in Synth)", dst, exp, PERIOD_FRAMES) != 0) { close(alsa_fd); return 1; }
        bool xrun = false;
        if (alsa_write_frames(alsa_fd, dst, PERIOD_FRAMES, &xrun) < 0) { close(alsa_fd); return 1; }
        total_sent += PERIOD_FRAMES;
    }
    ioctl(alsa_fd, SNDRV_PCM_IOCTL_DRAIN);
    close(alsa_fd);
    mmio_write(ctrl, REG_FRAMES_OUT, total_sent);
    int viol = check_cache_violations();
    if (viol != 0) {
        fprintf(stderr, "[FAIL] Detected %d UDMABUF_CACHE_VIOLATION entries!\n", viol);
        return 1;
    }
    printf("[PASS] Test 6: Built-in Synth (4 waves) + ALSA (%u frames) + ZERO_VIOLATIONS\n", total_sent);
    printf("ALL 6 SOUNDLAB AUDIO DSP TESTS PASSED!\n");
    return 0;
}

/* Minimal 256x256 BMP oscilloscope fallback (only updated in built-in synth mode) */
static void render_scope_bmp(const int16_t *pcm, size_t frames) {
    static uint8_t bmp[54 + HDMI_W * HDMI_H * 3];
    memset(bmp, 0, sizeof(bmp));
    uint32_t fsize = (uint32_t)sizeof(bmp);
    bmp[0] = 'B'; bmp[1] = 'M';
    memcpy(bmp + 2, &fsize, 4);
    uint32_t off = 54;
    memcpy(bmp + 10, &off, 4);
    uint32_t hsz = 40;
    memcpy(bmp + 14, &hsz, 4);
    int32_t w = HDMI_W, h = HDMI_H;
    memcpy(bmp + 18, &w, 4);
    memcpy(bmp + 22, &h, 4);
    uint16_t planes = 1, bpp = 24;
    memcpy(bmp + 26, &planes, 2);
    memcpy(bmp + 28, &bpp, 2);

    /* Subtle dark slate background + grid */
    for (int y = 0; y < HDMI_H; y++) {
        for (int x = 0; x < HDMI_W; x++) {
            uint8_t *p = bmp + 54 + (y * HDMI_W + x) * 3;
            bool grid = (x % 32 == 0) || (y % 32 == 0);
            p[0] = grid ? 44 : 24; /* B */
            p[1] = grid ? 32 : 16; /* G */
            p[2] = grid ? 24 : 12; /* R */
        }
    }
    /* Draw L (cyan) and R (amber) waveform */
    int prev_ly = HDMI_H / 2, prev_ry = HDMI_H / 2;
    for (int x = 0; x < HDMI_W; x++) {
        size_t idx = (size_t)x * (frames - 1u) / (HDMI_W - 1u);
        int ly = HDMI_H / 2 + (pcm[idx * 2u] * (HDMI_H / 2 - 14)) / 32768;
        int ry = HDMI_H / 2 + (pcm[idx * 2u + 1u] * (HDMI_H / 2 - 14)) / 32768;
        int y0 = ly < prev_ly ? ly : prev_ly;
        int y1 = ly > prev_ly ? ly : prev_ly;
        for (int y = y0; y <= y1; y++) {
            if (y >= 0 && y < HDMI_H) {
                uint8_t *p = bmp + 54 + (y * HDMI_W + x) * 3;
                p[0] = 245; p[1] = 210; p[2] = 60;
            }
        }
        y0 = ry < prev_ry ? ry : prev_ry;
        y1 = ry > prev_ry ? ry : prev_ry;
        for (int y = y0; y <= y1; y++) {
            if (y >= 0 && y < HDMI_H) {
                uint8_t *p = bmp + 54 + (y * HDMI_W + x) * 3;
                p[0] = 40; p[1] = 175; p[2] = 245;
            }
        }
        prev_ly = ly;
        prev_ry = ry;
    }

    int fd = open(HDMI_BMP_TMP, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd >= 0) {
        size_t written = 0;
        bool write_ok = true;
        while (written < sizeof(bmp)) {
            ssize_t n = write(fd, bmp + written, sizeof(bmp) - written);
            if (n < 0) {
                if (errno == EINTR) continue;
                write_ok = false;
                break;
            }
            if (n == 0) {
                write_ok = false;
                break;
            }
            written += (size_t)n;
        }
        if (close(fd) != 0) write_ok = false;
        if (write_ok) {
            if (rename(HDMI_BMP_TMP, HDMI_BMP_PATH) != 0) {
                unlink(HDMI_BMP_TMP);
            }
        } else {
            unlink(HDMI_BMP_TMP);
        }
    }
}

/* ============================================================================
 * Audio DSP Telemetry Metrics (F-BB /tmp/fbb_scenario_telemetry.json contract)
 * ============================================================================ */
typedef struct {
    double   peak_l;
    double   peak_r;
    double   rms_l_dbfs;
    double   rms_r_dbfs;
    double   dc_offset_l;
    double   dc_offset_r;
    double   hf_energy_ratio;    /* L2 RMS(diff) / RMS(sig): sensitive to LPF slope & spikes */
    double   max_step_jump;      /* max(|s[i] - s[i-1]|) / 32768: catches abrupt jumps/glitches */
    double   repeated_adj_ratio;
    double   est_freq_hz;
    uint32_t zero_crossings_l;
    uint32_t clipped_samples;
    uint32_t unique_levels_l;
} AudioMetrics;

static void compute_audio_metrics(const int16_t *pcm, size_t frames, AudioMetrics *m) {
    memset(m, 0, sizeof(*m));
    if (!pcm || frames == 0u) {
        m->rms_l_dbfs = -96.0;
        m->rms_r_dbfs = -96.0;
        return;
    }

    double sum_l = 0.0, sum_r = 0.0;
    double sum_sq_l = 0.0, sum_sq_r = 0.0;
    double diff_sq_l = 0.0;
    int32_t max_jmp_l = 0;
    int16_t max_l = 0, max_r = 0;
    uint32_t zc = 0, rising_zc = 0, clips = 0, rep_adj = 0;
    double first_rzc_pos = 0.0, last_rzc_pos = 0.0;
    /* 512-bucket hash bitmap to approximate distinct quantization levels cheaply */
    uint8_t seen[64];
    memset(seen, 0, sizeof(seen));
    uint32_t uniq = 0;

    for (size_t i = 0; i < frames; i++) {
        int32_t l = pcm[i * 2u];
        int32_t r = pcm[i * 2u + 1u];
        int32_t al = (l < 0) ? -l : l;
        int32_t ar = (r < 0) ? -r : r;
        if (al > max_l) max_l = (int16_t)(al > 32767 ? 32767 : al);
        if (ar > max_r) max_r = (int16_t)(ar > 32767 ? 32767 : ar);
        if (al >= 32760 || ar >= 32760) clips++;
        sum_l += (double)l;
        sum_r += (double)r;
        sum_sq_l += (double)l * (double)l;
        sum_sq_r += (double)r * (double)r;
        if (i > 0u) {
            int32_t pl = pcm[(i - 1u) * 2u];
            int32_t dl = l - pl;
            int32_t adl = (dl < 0) ? -dl : dl;
            diff_sq_l += (double)dl * (double)dl;
            if (adl > max_jmp_l) max_jmp_l = adl;
            if ((pl <= 0 && l > 0) || (pl >= 0 && l < 0)) zc++;
            if (pl <= 0 && l > 0) {
                double frac = (double)(-pl) / (double)(l - pl);
                double pos = (double)(i - 1u) + frac;
                if (rising_zc == 0u) first_rzc_pos = pos;
                last_rzc_pos = pos;
                rising_zc++;
            }
            if (l == pl) rep_adj++;
        }
        uint32_t bucket = ((uint32_t)(uint16_t)l >> 7) & 511u; /* 9-bit quantized level bucket */
        if ((seen[bucket >> 3] & (uint8_t)(1u << (bucket & 7u))) == 0u) {
            seen[bucket >> 3] |= (uint8_t)(1u << (bucket & 7u));
            uniq++;
        }
    }

    double rms_l = sqrt(sum_sq_l / (double)frames) / 32768.0;
    double rms_r = sqrt(sum_sq_r / (double)frames) / 32768.0;
    double diff_rms_l = (frames > 1u) ? (sqrt(diff_sq_l / (double)(frames - 1u)) / 32768.0) : 0.0;
    m->peak_l = (double)max_l / 32768.0;
    m->peak_r = (double)max_r / 32768.0;
    m->rms_l_dbfs = (rms_l > 1e-6) ? (20.0 * log10(rms_l)) : -96.0;
    m->rms_r_dbfs = (rms_r > 1e-6) ? (20.0 * log10(rms_r)) : -96.0;
    if (m->rms_l_dbfs < -96.0) m->rms_l_dbfs = -96.0;
    if (m->rms_r_dbfs < -96.0) m->rms_r_dbfs = -96.0;
    m->dc_offset_l = (sum_l / (double)frames) / 32768.0;
    m->dc_offset_r = (sum_r / (double)frames) / 32768.0;
    m->hf_energy_ratio = (rms_l > 1e-5) ? (diff_rms_l / rms_l) : 0.0;
    m->max_step_jump = (double)max_jmp_l / 32768.0;
    m->repeated_adj_ratio = (frames > 1u) ? ((double)rep_adj / (double)(frames - 1u)) : 0.0;
    m->zero_crossings_l = zc;
    if (rising_zc >= 2u && last_rzc_pos > first_rzc_pos) {
        m->est_freq_hz = (double)(rising_zc - 1u) * (double)SAMPLE_RATE / (last_rzc_pos - first_rzc_pos);
    } else {
        m->est_freq_hz = (double)zc * (double)SAMPLE_RATE / (2.0 * (double)frames);
    }
    m->clipped_samples = clips;
    m->unique_levels_l = uniq;
}

static void write_telemetry_json(volatile uint32_t *ctrl,
                                 const int16_t *in_pcm,
                                 const int16_t *out_pcm,
                                 bool has_ext_input,
                                 size_t frames,
                                 uint32_t play_state,
                                 uint32_t frames_out,
                                 uint32_t xrun_cnt,
                                 int32_t alsa_delay,
                                 int32_t src_buffered) {
    AudioMetrics om, im;
    compute_audio_metrics(out_pcm, frames, &om);
    if (has_ext_input && in_pcm) {
        compute_audio_metrics(in_pcm, frames, &im);
    } else {
        memset(&im, 0, sizeof(im));
        im.rms_l_dbfs = -96.0;
        im.rms_r_dbfs = -96.0;
    }

    int32_t bypass_max_err = 0;
    double gain_ratio_rms = 0.0;
    double hf_ratio_change = 0.0;
    if (has_ext_input && in_pcm && out_pcm && frames > 0u) {
        for (size_t i = 0; i < frames * 2u; i++) {
            int32_t d = (int32_t)out_pcm[i] - (int32_t)in_pcm[i];
            if (d < 0) d = -d;
            if (d > bypass_max_err) bypass_max_err = d;
        }
        double rms_in_lin = (im.rms_l_dbfs <= -95.0) ? 0.0 : pow(10.0, im.rms_l_dbfs / 20.0);
        double rms_out_lin = (om.rms_l_dbfs <= -95.0) ? 0.0 : pow(10.0, om.rms_l_dbfs / 20.0);
        gain_ratio_rms = (rms_in_lin > 1e-5) ? (rms_out_lin / rms_in_lin) : 0.0;
        hf_ratio_change = (im.hf_energy_ratio > 1e-4) ? (om.hf_energy_ratio / im.hf_energy_ratio) : 0.0;
    }

    uint32_t flags      = mmio_read(ctrl, REG_CTRL_FLAGS);
    uint32_t osc_wave   = mmio_read(ctrl, REG_OSC_WAVE) & 3u;
    uint32_t osc_freq   = mmio_read(ctrl, REG_OSC_FREQ_HZ);
    uint32_t drive      = mmio_read(ctrl, REG_DRIVE);
    uint32_t lpf_alpha  = mmio_read(ctrl, REG_LPF_ALPHA);
    uint32_t bc_bits    = mmio_read(ctrl, REG_BITCRUSH_BITS);
    uint32_t bc_hold    = mmio_read(ctrl, REG_BITCRUSH_HOLD);
    uint32_t dly_smp    = mmio_read(ctrl, REG_DELAY_SAMPLES);
    uint32_t dly_fb     = mmio_read(ctrl, REG_DELAY_FEEDBACK);
    uint32_t dly_mix    = mmio_read(ctrl, REG_DELAY_MIX);
    uint32_t mgain      = mmio_read(ctrl, REG_MASTER_GAIN);
    uint32_t soft_clip  = mmio_read(ctrl, REG_SOFT_CLIP) & 1u;

    FILE *fp = fopen(TELEMETRY_JSON_TMP, "w");
    if (!fp) return;
    int pr = fprintf(fp,
        "{"
        "\"schema\":\"soundlab-dsp-telemetry/v1\","
        "\"sample_rate\":%u,"
        "\"period_frames\":%zu,"
        "\"play_state\":%u,"
        "\"frames_out\":%u,"
        "\"xrun_cnt\":%u,"
        "\"alsa_delay_frames\":%d,"
        "\"src_buffered_frames\":%d,"
        "\"has_ext_input\":%s,"
        "\"regs\":{"
          "\"ctrl_flags\":%u,"
          "\"src_select\":%u,"
          "\"bypass\":%u,"
          "\"wave_gate\":%u,"
          "\"ext_pause\":%u,"
          "\"osc_wave\":%u,"
          "\"osc_freq_hz\":%u,"
          "\"drive_q8\":%u,"
          "\"lpf_alpha\":%u,"
          "\"bitcrush_bits\":%u,"
          "\"bitcrush_hold\":%u,"
          "\"delay_samples\":%u,"
          "\"delay_feedback\":%u,"
          "\"delay_mix\":%u,"
          "\"master_gain_q8\":%u,"
          "\"soft_clip\":%u"
        "},"
        "\"out\":{"
          "\"peak_l\":%.4f,\"peak_r\":%.4f,"
          "\"rms_l_dbfs\":%.2f,\"rms_r_dbfs\":%.2f,"
          "\"dc_offset_l\":%.4f,\"dc_offset_r\":%.4f,"
          "\"hf_energy_ratio\":%.4f,"
          "\"max_step_jump\":%.4f,"
          "\"repeated_adj_ratio\":%.4f,"
          "\"est_freq_hz\":%.1f,"
          "\"zero_crossings_l\":%u,"
          "\"clipped_samples\":%u,"
          "\"unique_levels_l\":%u"
        "},"
        "\"in\":{"
          "\"peak_l\":%.4f,\"peak_r\":%.4f,"
          "\"rms_l_dbfs\":%.2f,\"rms_r_dbfs\":%.2f,"
          "\"hf_energy_ratio\":%.4f,"
          "\"max_step_jump\":%.4f,"
          "\"repeated_adj_ratio\":%.4f,"
          "\"clipped_samples\":%u,"
          "\"unique_levels_l\":%u"
        "},"
        "\"diff\":{"
          "\"bypass_max_abs_err\":%d,"
          "\"gain_ratio_rms\":%.4f,"
          "\"hf_ratio_change\":%.4f"
        "}"
        "}\n",
        SAMPLE_RATE, frames, play_state, frames_out, xrun_cnt,
        (int)alsa_delay, (int)src_buffered,
        has_ext_input ? "true" : "false",
        flags, (flags & FLAG_SRC_SELECT) ? 1u : 0u,
        (flags & FLAG_BYPASS) ? 1u : 0u,
        (flags & FLAG_WAVE_GATE) ? 1u : 0u,
        (flags & FLAG_EXT_PAUSE) ? 1u : 0u,
        osc_wave, osc_freq, drive, lpf_alpha, bc_bits, bc_hold,
        dly_smp, dly_fb, dly_mix, mgain, soft_clip,
        om.peak_l, om.peak_r, om.rms_l_dbfs, om.rms_r_dbfs,
        om.dc_offset_l, om.dc_offset_r, om.hf_energy_ratio, om.max_step_jump,
        om.repeated_adj_ratio, om.est_freq_hz, om.zero_crossings_l,
        om.clipped_samples, om.unique_levels_l,
        im.peak_l, im.peak_r, im.rms_l_dbfs, im.rms_r_dbfs,
        im.hf_energy_ratio, im.max_step_jump, im.repeated_adj_ratio,
        im.clipped_samples, im.unique_levels_l,
        (int)bypass_max_err, gain_ratio_rms, hf_ratio_change);
    bool write_ok = (pr >= 0) && !ferror(fp);
    if (fclose(fp) != 0) write_ok = false;
    if (write_ok) {
        if (rename(TELEMETRY_JSON_TMP, TELEMETRY_JSON_PATH) != 0) {
            unlink(TELEMETRY_JSON_TMP);
        }
    } else {
        unlink(TELEMETRY_JSON_TMP);
    }
}

static int run_interactive_loop(volatile uint32_t *dma, volatile uint32_t *ctrl,
                                uint8_t *src_buf, uint8_t *dst_buf) {
    int alsa_fd = alsa_open_and_prepare();
    if (alsa_fd < 0) return 1;

    /* Warm default preset: gentle sine wave with subtle LPF + delay */
    DspCfg def = {
        .ctrl_flags = FLAG_WAVE_GATE,
        .osc_wave = 2u,          /* Sine */
        .osc_freq_hz = 220u,     /* A3 */
        .drive = 256u,           /* 1.0x */
        .lpf_alpha = 180u,
        .bc_bits = 16u,
        .bc_hold = 1u,
        .dly_samples = 8192u,    /* ~170ms */
        .dly_feedback = 96u,
        .dly_mix = 64u,
        .master_gain = 180u,
        .soft_clip = 1u
    };
    /* Clear input u-dma-buf once at startup (never memset audio_dst before S2MM DMA) */
    memset(src_buf, 0, g_src_size);
    udmabuf_sync(UDMABUF_SRC_DEV, false, 0u, (uint32_t)g_src_size, DMA_TO_DEVICE);

    reset_dsp_rtl(ctrl);
    apply_dsp_cfg(ctrl, &def);
    mmio_write(ctrl, REG_SRC_WR_POS, 0u);
    mmio_write(ctrl, REG_SRC_RD_POS, 0u);
    mmio_write(ctrl, REG_FRAMES_OUT, 0u);
    mmio_write(ctrl, REG_XRUN_CNT, 0u);
    mmio_write(ctrl, REG_PLAY_STATE, 1u);

    printf("============================================================\n");
    printf(" SoundLab-FBB: Audio DSP Studio (48kHz / S16_LE / Stereo)\n");
    printf(" Enable 'Audio: ON' in HDMI Output to hear RTL DSP stream.\n");
    printf(" Use DSP Rack to tweak Drive/LPF/Bitcrush/Delay or switch\n");
    printf(" to External Media Deck (MP4/MP3/WAV).\n");
    printf("============================================================\n");
    fflush(stdout);

    uint32_t frames_out = 0;
    uint32_t xrun_cnt = 0;
    uint32_t bmp_div = 0;
    uint32_t tlm_div = 0;
    bool     idle_bmp_drawn = false;
    uint8_t  zero_buf[PERIOD_BYTES];
    int16_t  in_snapshot[PERIOD_FRAMES * CHANNELS];
    memset(zero_buf, 0, sizeof(zero_buf));
    memset(in_snapshot, 0, sizeof(in_snapshot));

    while (g_running) {
        snd_pcm_sframes_t delay = 0;
        if (ioctl(alsa_fd, SNDRV_PCM_IOCTL_DELAY, &delay) < 0) {
            delay = 0;
        }
        if (delay >= (snd_pcm_sframes_t)TARGET_QUEUE_FRAMES) {
            usleep(2000);
            continue;
        }

        uint32_t flags = mmio_read(ctrl, REG_CTRL_FLAGS);
        bool ext_mode = (flags & FLAG_SRC_SELECT) != 0;
        uint32_t src_off = 0u;
        uint32_t ring_frame = 0u;
        uint32_t rd_before_dma = 0u;
        int32_t src_buffered = 0;
        bool process_dma = true;

        if (ext_mode) {
            uint32_t wr = mmio_read(ctrl, REG_SRC_WR_POS);
            uint32_t rd = mmio_read(ctrl, REG_SRC_RD_POS);
            bool ext_paused = (flags & FLAG_EXT_PAUSE) != 0;
            /* Signed wrap-safe delta prevents uint32 underflow when wr lags behind rd */
            int32_t avail = (int32_t)(wr - rd);
            src_buffered = avail > 0 ? avail : 0;
            if (ext_paused || avail < (int32_t)PERIOD_FRAMES) {
                /* Wait cleanly with silence when media is stopped, paused, or buffering */
                mmio_write(ctrl, REG_PLAY_STATE, 0u);
                if (delay < (snd_pcm_sframes_t)(PERIOD_FRAMES * 2u)) {
                    bool xrun = false;
                    alsa_write_frames(alsa_fd, zero_buf, PERIOD_FRAMES, &xrun);
                    if (xrun) xrun_cnt++;
                }
                if (!idle_bmp_drawn) {
                    render_scope_bmp((const int16_t *)zero_buf, PERIOD_FRAMES);
                    write_telemetry_json(ctrl, NULL, (const int16_t *)zero_buf, false,
                                         PERIOD_FRAMES, 0u, frames_out, xrun_cnt,
                                         (int32_t)delay, src_buffered);
                    idle_bmp_drawn = true;
                }
                usleep(2000);
                process_dma = false;
            } else {
                rd_before_dma = rd;
                ring_frame = rd % SRC_RING_FRAMES;
                src_off = ring_frame * FRAME_BYTES;
                mmio_write(ctrl, REG_PLAY_STATE, 2u);
                idle_bmp_drawn = false;
            }
        } else {
            /* Clear dummy region once when running built-in synth (safe offset 0) */
            src_off = 0u;
            mmio_write(ctrl, REG_PLAY_STATE, (flags & FLAG_WAVE_GATE) ? 1u : 0u);
            idle_bmp_drawn = false;
        }

        if (!process_dma) {
            mmio_write(ctrl, REG_XRUN_CNT, xrun_cnt);
            continue;
        }

        int dma_rc = 0;
        if (ext_mode && (ring_frame + PERIOD_FRAMES > SRC_RING_FRAMES)) {
            /* Split wrap-around transfer so we never read past the end of audio_src */
            uint32_t first_frames = SRC_RING_FRAMES - ring_frame;
            uint32_t second_frames = PERIOD_FRAMES - first_frames;
            uint32_t first_bytes = first_frames * FRAME_BYTES;
            uint32_t second_bytes = second_frames * FRAME_BYTES;
            memcpy(in_snapshot, src_buf + src_off, first_bytes);
            memcpy(((uint8_t *)in_snapshot) + first_bytes, src_buf, second_bytes);
            dma_rc = run_audio_dma(dma, src_off, 0u, first_bytes);
            if (dma_rc == 0) {
                dma_rc = run_audio_dma(dma, 0u, first_bytes, second_bytes);
            }
        } else {
            if (ext_mode) {
                /* Copy raw input chunk before DMA for accurate in-vs-out DSP telemetry */
                memcpy(in_snapshot, src_buf + src_off, PERIOD_BYTES);
            }
            dma_rc = run_audio_dma(dma, src_off, 0u, PERIOD_BYTES);
        }

        if (dma_rc != 0) {
            fprintf(stderr, "[WARN] Audio DMA failed; retrying...\n");
            usleep(5000);
            continue;
        }

        if (ext_mode) {
            /* Re-validate control state after DMA to avoid TOCTOU overwrite on concurrent seek/pause */
            uint32_t rd_now = mmio_read(ctrl, REG_SRC_RD_POS);
            uint32_t wr_now = mmio_read(ctrl, REG_SRC_WR_POS);
            uint32_t flags_now = mmio_read(ctrl, REG_CTRL_FLAGS);
            if (rd_now != rd_before_dma ||
                (int32_t)(wr_now - rd_now) < (int32_t)PERIOD_FRAMES ||
                (flags_now & FLAG_SRC_SELECT) == 0u ||
                (flags_now & FLAG_EXT_PAUSE) != 0u) {
                continue;
            }
            mmio_write(ctrl, REG_SRC_RD_POS, rd_before_dma + PERIOD_FRAMES);
        }

        bool xrun = false;
        if (alsa_write_frames(alsa_fd, dst_buf, PERIOD_FRAMES, &xrun) < 0) {
            fprintf(stderr, "[WARN] ALSA write failed: %s\n", strerror(errno));
            usleep(5000);
            continue;
        }
        if (xrun) xrun_cnt++;
        frames_out += PERIOD_FRAMES;
        mmio_write(ctrl, REG_FRAMES_OUT, frames_out);
        mmio_write(ctrl, REG_XRUN_CNT, xrun_cnt);

        if ((bmp_div++ % 5u) == 0u) {
            render_scope_bmp((const int16_t *)dst_buf, PERIOD_FRAMES);
        }
        if ((tlm_div++ % 10u) == 0u) {
            uint32_t pstate = ext_mode ? 2u : ((flags & FLAG_WAVE_GATE) ? 1u : 0u);
            write_telemetry_json(ctrl, ext_mode ? in_snapshot : NULL,
                                 (const int16_t *)dst_buf, ext_mode,
                                 PERIOD_FRAMES, pstate, frames_out, xrun_cnt,
                                 (int32_t)delay, src_buffered);
        }
    }

    ioctl(alsa_fd, SNDRV_PCM_IOCTL_DROP);
    close(alsa_fd);
    mmio_write(ctrl, REG_PLAY_STATE, 0u);
    return 0;
}

int main(int argc, char **argv) {
    bool batch_mode = false;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--batch") == 0) batch_mode = true;
    }

    signal(SIGINT, handle_sig);
    signal(SIGTERM, handle_sig);

    volatile uint32_t *gpio = NULL, *dma = NULL, *ctrl = NULL;
    size_t gpio_sz = 0, dma_sz = 0, ctrl_sz = 0;
    int gpio_fd = -1, dma_fd = -1, ctrl_fd = -1;
    uint8_t *src_buf = NULL, *dst_buf = NULL;
    int src_fd = -1, dst_fd = -1;
    int rc = 1;

    if (open_uio_mmio(UIO_GPIO_NAME, &gpio, &gpio_sz, &gpio_fd) != 0) goto cleanup;
    if (open_uio_mmio(UIO_DMA_NAME, &dma, &dma_sz, &dma_fd) != 0) goto cleanup;
    if (open_uio_mmio(UIO_CTRL_NAME, &ctrl, &ctrl_sz, &ctrl_fd) != 0) goto cleanup;
    if (open_udmabuf(UDMABUF_SRC_DEV, &src_buf, &g_src_phys, &g_src_size, &src_fd) != 0) goto cleanup;
    if (open_udmabuf(UDMABUF_DST_DEV, &dst_buf, &g_dst_phys, &g_dst_size, &dst_fd) != 0) goto cleanup;
    if (g_src_size < (size_t)SRC_RING_FRAMES * FRAME_BYTES || g_dst_size < PERIOD_BYTES) {
        fprintf(stderr, "[ERROR] u-dma-buf too small: src=%zu (need %u), dst=%zu (need %u)\n",
                g_src_size, SRC_RING_FRAMES * FRAME_BYTES, g_dst_size, PERIOD_BYTES);
        goto cleanup;
    }

    /* Suppress unused-variable warning while keeping gpio0 discovered cleanly */
    (void)gpio;

    rc = batch_mode
        ? run_batch_tests(dma, ctrl, src_buf, dst_buf)
        : run_interactive_loop(dma, ctrl, src_buf, dst_buf);

cleanup:
    if (dst_buf) munmap(dst_buf, g_dst_size);
    if (dst_fd >= 0) close(dst_fd);
    if (src_buf) munmap(src_buf, g_src_size);
    if (src_fd >= 0) close(src_fd);
    if (ctrl) munmap((void *)ctrl, ctrl_sz);
    if (ctrl_fd >= 0) close(ctrl_fd);
    if (dma) munmap((void *)dma, dma_sz);
    if (dma_fd >= 0) close(dma_fd);
    if (gpio) munmap((void *)gpio, gpio_sz);
    if (gpio_fd >= 0) close(gpio_fd);
    return rc;
}
