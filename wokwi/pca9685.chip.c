// Wokwi Custom Chip: NXP PCA9685 16-Channel 12-Bit I2C PWM Driver (Address 0x40)
// Drives 4-DOF Robotic Arm Servos (Ch 0-3) at 50 Hz hardware PWM (544-2400 us)
// Compatible with Adafruit_PWMServoDriver library over shared ESP32 I2C bus.

#include "wokwi-api.h"
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <stdbool.h>

#define PCA9685_ADDR      0x40
#define REG_MODE1         0x00
#define REG_MODE2         0x01
#define REG_LED0_ON_L     0x06
#define REG_ALL_LED_ON_L  0xFA
#define REG_PRE_SCALE     0xFE

#define MODE1_SLEEP       0x10
#define MODE1_AI          0x20
#define MODE1_RESTART     0x80

#define NUM_CHANNELS      6

typedef struct {
  uint8_t regs[256];
  uint8_t reg_ptr;
  bool expect_reg_addr;
  uint32_t period_us;
  pin_t oe_pin;
  pin_t pwm_pins[NUM_CHANNELS];
  timer_t frame_timer;
  timer_t off_timers[NUM_CHANNELS];
} pca9685_state_t;

typedef struct {
  pca9685_state_t *chip;
  uint8_t ch;
} ch_ctx_t;

static void on_channel_off(void *user_data) {
  ch_ctx_t *ctx = (ch_ctx_t *)user_data;
  pin_write(ctx->chip->pwm_pins[ctx->ch], LOW);
}

static void on_pwm_frame(void *user_data) {
  pca9685_state_t *chip = (pca9685_state_t *)user_data;

  // Respect SLEEP bit and active-LOW OE pin (unconnected/LOW = enabled)
  if ((chip->regs[REG_MODE1] & MODE1_SLEEP) || pin_read(chip->oe_pin) == HIGH) {
    for (int i = 0; i < NUM_CHANNELS; i++) {
      pin_write(chip->pwm_pins[i], LOW);
    }
    return;
  }

  for (int i = 0; i < NUM_CHANNELS; i++) {
    uint8_t base = REG_LED0_ON_L + (i * 4);
    uint16_t on_val  = ((uint16_t)chip->regs[base + 1] << 8) | chip->regs[base + 0];
    uint16_t off_val = ((uint16_t)chip->regs[base + 3] << 8) | chip->regs[base + 2];

    bool full_on  = (on_val & 0x1000) != 0;
    bool full_off = (off_val & 0x1000) != 0;

    if (full_off) {
      pin_write(chip->pwm_pins[i], LOW);
      continue;
    }
    if (full_on) {
      pin_write(chip->pwm_pins[i], HIGH);
      continue;
    }

    uint16_t on_tick  = on_val & 0x0FFF;
    uint16_t off_tick = off_val & 0x0FFF;
    uint16_t ticks = (off_tick - on_tick) & 0x0FFF;

    if (ticks == 0) {
      pin_write(chip->pwm_pins[i], LOW);
      continue;
    }

    uint32_t pulse_us = (uint32_t)(((uint64_t)ticks * (uint64_t)chip->period_us) / 4096ULL);
    if (pulse_us < 50) {
      pin_write(chip->pwm_pins[i], LOW);
    } else if (pulse_us >= chip->period_us - 50) {
      pin_write(chip->pwm_pins[i], HIGH);
    } else {
      pin_write(chip->pwm_pins[i], HIGH);
      timer_start(chip->off_timers[i], pulse_us, false);
    }
  }
}

static void update_period(pca9685_state_t *chip) {
  uint8_t prescale = chip->regs[REG_PRE_SCALE];
  if (prescale < 3) prescale = 3;
  // Nominal internal oscillator: 25 MHz -> period_us = (prescale + 1) * 4096 / 25
  uint32_t p_us = (uint32_t)(((uint64_t)(prescale + 1) * 4096ULL) / 25ULL);
  if (p_us < 1000) p_us = 1000;
  if (p_us > 40000) p_us = 40000;
  chip->period_us = p_us;
  timer_start(chip->frame_timer, chip->period_us, true);
}

static bool on_i2c_connect(void *user_data, uint32_t address, bool read) {
  pca9685_state_t *chip = (pca9685_state_t *)user_data;
  (void)address;
  if (!read) {
    chip->expect_reg_addr = true;
  }
  return true;
}

static uint8_t on_i2c_read(void *user_data) {
  pca9685_state_t *chip = (pca9685_state_t *)user_data;
  uint8_t val = chip->regs[chip->reg_ptr];
  if (chip->regs[REG_MODE1] & MODE1_AI) {
    chip->reg_ptr++;
  }
  return val;
}

static bool on_i2c_write(void *user_data, uint8_t data) {
  pca9685_state_t *chip = (pca9685_state_t *)user_data;

  if (chip->expect_reg_addr) {
    chip->reg_ptr = data;
    chip->expect_reg_addr = false;
    return true;
  }

  uint8_t reg = chip->reg_ptr;
  if (reg == REG_MODE1) {
    // Clearing RESTART bit after wake is handled cleanly
    chip->regs[REG_MODE1] = data & ~MODE1_RESTART;
  } else if (reg == REG_PRE_SCALE) {
    chip->regs[REG_PRE_SCALE] = data;
    update_period(chip);
  } else if (reg >= REG_ALL_LED_ON_L && reg <= REG_ALL_LED_ON_L + 3) {
    uint8_t offset = reg - REG_ALL_LED_ON_L;
    for (int i = 0; i < NUM_CHANNELS; i++) {
      chip->regs[REG_LED0_ON_L + i * 4 + offset] = data;
    }
  } else {
    chip->regs[reg] = data;
  }

  if (chip->regs[REG_MODE1] & MODE1_AI) {
    chip->reg_ptr++;
  }
  return true;
}

static void on_i2c_disconnect(void *user_data) {
  (void)user_data;
}

void chip_init(void) {
  pca9685_state_t *chip = calloc(1, sizeof(pca9685_state_t));
  chip->regs[REG_MODE1] = MODE1_AI;
  chip->regs[REG_PRE_SCALE] = 121; // ~50 Hz default (20,000 us period)
  chip->period_us = 20000;

  chip->oe_pin = pin_init("OE", INPUT_PULLDOWN);
  const char *pin_names[NUM_CHANNELS] = {"PWM0", "PWM1", "PWM2", "PWM3", "PWM4", "PWM5"};

  for (int i = 0; i < NUM_CHANNELS; i++) {
    chip->pwm_pins[i] = pin_init(pin_names[i], OUTPUT_LOW);
    ch_ctx_t *ctx = malloc(sizeof(ch_ctx_t));
    ctx->chip = chip;
    ctx->ch = (uint8_t)i;
    timer_config_t off_cfg = {
      .callback = on_channel_off,
      .user_data = ctx,
    };
    chip->off_timers[i] = timer_init(&off_cfg);
  }

  i2c_config_t i2c_cfg = {
    .user_data = chip,
    .address = PCA9685_ADDR,
    .scl = pin_init("SCL", INPUT_PULLUP),
    .sda = pin_init("SDA", INPUT_PULLUP),
    .connect = on_i2c_connect,
    .read = on_i2c_read,
    .write = on_i2c_write,
    .disconnect = on_i2c_disconnect,
  };
  i2c_init(&i2c_cfg);

  timer_config_t frame_cfg = {
    .callback = on_pwm_frame,
    .user_data = chip,
  };
  chip->frame_timer = timer_init(&frame_cfg);
  timer_start(chip->frame_timer, chip->period_us, true);
}
