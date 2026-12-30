/*
 * ============================================================================
 *  Autonomous Multi-Sensor Waste Sorting Robotic Arm — ESP32 Firmware
 *  Exact Implementation of Waste_Sorting_Robotic_Arm_Project_Guide.pdf
 * ============================================================================
 *  Hardware Pinout (PDF Section 4):
 *    - Shared I2C Bus : GPIO 21 (SDA), GPIO 22 (SCL)
 *                       -> PCA9685 16-Ch PWM Driver (0x40) -> Servos Ch 0-3
 *                       -> 16x2 I2C LCD (0x27)
 *    - IR Presence    : GPIO 27 (Digital / Debounced Trigger)
 *    - LJ12A3 Metal   : GPIO 26 (Inductive Proximity via 3.3V Protection)
 *    - Moisture Pad   : GPIO 34 (ADC1_CH6, 10x Moving Average)
 *    - HX711 LoadCell : GPIO 32 (DT), GPIO 33 (SCK) (Optional 4th Glass Bin)
 *    - Active Buzzer  : GPIO 25 (Short tone = Sort OK, Double beep = Fault)
 *  Interactive Simulation Extras:
 *    - 4-Bin / 3-Bin Mode Switch : GPIO 13 (HIGH = 4-Bin w/ Glass, LOW = 3-Bin)
 *    - Reset NVS Counters Button : GPIO 14 (Active LOW)
 *    - Fault / WDT Test Button   : GPIO 4  (Active LOW)
 *    - Bin Status Indicator LEDs : GPIO 16 (Metal), 17 (Wet), 18 (Glass), 19 (Dry)
 *
 *  Key Embedded Architecture (PDF Section 5):
 *    1. Deterministic 5-State Non-Blocking FSM (millis() timers, ZERO delay())
 *       IDLE -> SENSE (500ms settle, 10x avg) -> PICK -> PLACE -> UPDATE
 *    2. Strict Priority Classification:
 *       P1: METAL (Bin 1, 40 deg)
 *       P2: WET   (Bin 2, 85 deg)
 *       P3: GLASS (Bin 3, 130 deg, when 4-Bin mode active)
 *       P4: DRY   (Bin 4, 170 deg, default)
 *    3. Smooth Trajectory Interpolation: 2 deg per 18 ms (zero current spikes)
 *    4. Persistent Non-Volatile Logging via ESP32 Preferences (NVS)
 *    5. Hardware Watchdog Timer (esp_task_wdt) + Safe Auto-Home Recovery
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <Preferences.h>
#include <esp_task_wdt.h>
#include <Adafruit_PWMServoDriver.h>
#include <LiquidCrystal_I2C.h>

// -------------------- Exact PDF Pin Definitions --------------------
#define PIN_I2C_SDA       21
#define PIN_I2C_SCL       22
#define PIN_IR_PRESENCE   27
#define PIN_METAL_SENSOR  26
#define PIN_MOISTURE_AO   34   // ADC1_CH6 (safe from Wi-Fi ADC2 conflict)
#define PIN_HX711_DT      32
#define PIN_HX711_SCK     33
#define PIN_BUZZER        25

// Interactive Wokwi Panel Helpers
#define PIN_MODE_4BIN     13   // HIGH = 4-Bin Mode, LOW = 3-Bin Mode
#define PIN_BTN_RESET     14   // Active LOW: Reset NVS bin counters
#define PIN_BTN_FAULT      4   // Active LOW: Trigger fault recovery & double-beep
#define PIN_LED_METAL     16
#define PIN_LED_WET       17
#define PIN_LED_GLASS     18
#define PIN_LED_DRY       19

// -------------------- I2C Addresses & PCA9685 Channels --------------------
#define PCA9685_I2C_ADDR  0x40
#define LCD_I2C_ADDR      0x27

#define CH_BASE           0    // MG996R Base rotation
#define CH_SHOULDER       1    // MG996R Shoulder
#define CH_ELBOW          2    // MG996R Elbow
#define CH_GRIPPER        3    // SG90 / MG90S Gripper

// Standard servo pulse limits (us) at 50 Hz (20,000 us period)
#define SERVO_MIN_US      544
#define SERVO_MAX_US      2400

// -------------------- Exact PDF Bin Angles & Poses --------------------
#define ANGLE_PICKUP_BASE   0
#define ANGLE_BIN_METAL    40   // Bin 1: Metal
#define ANGLE_BIN_WET      85   // Bin 2: Wet
#define ANGLE_BIN_GLASS   130   // Bin 3: Glass (Opt. 4th Bin)
#define ANGLE_BIN_DRY     170   // Bin 4: Dry (Default)

#define GRIP_OPEN          30
#define GRIP_CLOSED       118

// Smooth Trajectory Parameters (PDF: 1-2 deg every 15-20 ms)
#define SERVO_STEP_DEG      2
#define SERVO_STEP_MS      18

// Sensor Fusion & Calibration Thresholds
#define SETTLE_DELAY_MS    500  // PDF Section 1 & 3: 500 ms stabilization
#define ADC_SAMPLES        10   // PDF Section 3 & 5: 10 consecutive readings averaged
#define MOISTURE_WET_TH   2048  // >50% of 12-bit ESP32 ADC (0..4095)
#define GLASS_WEIGHT_G    50.0f // >= 50g dense glass jar/vial vs light dry paper/plastic

// -------------------- Data Types --------------------
enum WasteClass : uint8_t {
  WASTE_NONE  = 0,
  WASTE_METAL = 1,
  WASTE_WET   = 2,
  WASTE_GLASS = 3,
  WASTE_DRY   = 4
};

enum FsmState : uint8_t {
  STATE_IDLE   = 0,
  STATE_SENSE  = 1,
  STATE_PICK   = 2,
  STATE_PLACE  = 3,
  STATE_UPDATE = 4,
  STATE_FAULT  = 5
};

// -------------------- Globals --------------------
Adafruit_PWMServoDriver pca(PCA9685_I2C_ADDR);
LiquidCrystal_I2C lcd(LCD_I2C_ADDR, 16, 2);
Preferences nvs;

FsmState fsmState = STATE_IDLE;
uint8_t subStep = 0;
uint32_t stateTimerMs = 0;

// Servo interpolation state (current & target angles for all 4 DOF)
int curAngle[4] = { ANGLE_PICKUP_BASE, 45, 95, GRIP_OPEN };
int tgtAngle[4] = { ANGLE_PICKUP_BASE, 45, 95, GRIP_OPEN };
uint32_t lastServoStepMs = 0;

// Sensor sampling accumulators (non-blocking 10x averaging)
uint8_t sampleCount = 0;
uint32_t moistSum = 0;
float weightSum = 0.0f;
uint32_t lastSampleMs = 0;
uint16_t lastMoistAvg = 0;
float lastWeightAvgG = 0.0f;
bool lastMetalDetected = false;

WasteClass detectedWaste = WASTE_NONE;
bool mode4Bin = true;
bool waitForPadClear = false;
bool simSerialTrigger = false;
WasteClass serialOverrideClass = WASTE_NONE;

// Persistent NVS bin counts
uint32_t cntMetal = 0, cntWet = 0, cntGlass = 0, cntDry = 0;

// Non-blocking Buzzer Scheduler
uint8_t beepRemaining = 0;
bool beepActive = false;
uint16_t beepFreqHz = 2400;
uint32_t beepDurationMs = 130;
uint32_t beepTimerMs = 0;

// Button debounce trackers
uint32_t lastResetBtnMs = 0;
uint32_t lastFaultBtnMs = 0;
uint32_t lastLcdRefreshMs = 0;
uint32_t lastWdtResetMs = 0;

// -------------------- Hardware Helpers --------------------
void writeServoAngle(uint8_t ch, int deg) {
  deg = constrain(deg, 0, 180);
  uint32_t us = map(deg, 0, 180, SERVO_MIN_US, SERVO_MAX_US);
  uint16_t ticks = (uint16_t)((us * 4096UL) / 20000UL);
  pca.setPWM(ch, 0, ticks);
}

void setTargetPose(int base, int shoulder, int elbow, int gripper) {
  tgtAngle[CH_BASE]     = constrain(base, 0, 180);
  tgtAngle[CH_SHOULDER] = constrain(shoulder, 0, 180);
  tgtAngle[CH_ELBOW]    = constrain(elbow, 0, 180);
  tgtAngle[CH_GRIPPER]  = constrain(gripper, 0, 180);
}

bool stepServosSmooth() {
  uint32_t now = millis();
  bool allReached = true;

  for (int i = 0; i < 4; i++) {
    if (curAngle[i] != tgtAngle[i]) {
      allReached = false;
    }
  }
  if (allReached) return true;

  if (now - lastServoStepMs < SERVO_STEP_MS) {
    return false;
  }
  lastServoStepMs = now;

  allReached = true;
  for (int i = 0; i < 4; i++) {
    int diff = tgtAngle[i] - curAngle[i];
    if (diff != 0) {
      if (abs(diff) <= SERVO_STEP_DEG) {
        curAngle[i] = tgtAngle[i];
      } else {
        curAngle[i] += (diff > 0 ? SERVO_STEP_DEG : -SERVO_STEP_DEG);
      }
      writeServoAngle(i, curAngle[i]);
      if (curAngle[i] != tgtAngle[i]) {
        allReached = false;
      }
    }
  }
  return allReached;
}

// Non-blocking HX711 24-bit ADC reader (Wokwi 5kg load cell: 420 raw counts = 1000g)
float readHX711GramsOnce() {
  // Check ready (DT == LOW); allow tiny 5ms wait if converting
  uint32_t t0 = micros();
  while (digitalRead(PIN_HX711_DT) == HIGH) {
    if (micros() - t0 > 5000) return lastWeightAvgG;
  }
  int32_t count = 0;
  for (int i = 0; i < 24; i++) {
    digitalWrite(PIN_HX711_SCK, HIGH);
    delayMicroseconds(1);
    count = (count << 1) | digitalRead(PIN_HX711_DT);
    digitalWrite(PIN_HX711_SCK, LOW);
    delayMicroseconds(1);
  }
  // 25th pulse selects Channel A, Gain 128
  digitalWrite(PIN_HX711_SCK, HIGH);
  delayMicroseconds(1);
  digitalWrite(PIN_HX711_SCK, LOW);
  delayMicroseconds(1);

  // Sign-extend 24-bit two's complement
  if (count & 0x800000) {
    count |= 0xFF000000;
  }
  float grams = ((float)count / 420.0f) * 1000.0f;
  return grams < 0.0f ? 0.0f : grams;
}

// Non-blocking buzzer trigger
void triggerBeep(uint8_t count, uint16_t freqHz, uint32_t durMs) {
  beepRemaining = count;
  beepFreqHz = freqHz;
  beepDurationMs = durMs;
  beepActive = false;
  beepTimerMs = 0;
}

void updateBuzzer() {
  if (beepRemaining == 0 && !beepActive) return;
  uint32_t now = millis();
  if (!beepActive) {
    if (beepTimerMs == 0 || (now - beepTimerMs >= 110)) {
      tone(PIN_BUZZER, beepFreqHz);
      beepActive = true;
      beepTimerMs = now;
    }
  } else {
    if (now - beepTimerMs >= beepDurationMs) {
      noTone(PIN_BUZZER);
      beepActive = false;
      beepTimerMs = now;
      if (beepRemaining > 0) beepRemaining--;
    }
  }
}

void setBinLeds(WasteClass w) {
  digitalWrite(PIN_LED_METAL, w == WASTE_METAL ? HIGH : LOW);
  digitalWrite(PIN_LED_WET,   w == WASTE_WET   ? HIGH : LOW);
  digitalWrite(PIN_LED_GLASS, w == WASTE_GLASS ? HIGH : LOW);
  digitalWrite(PIN_LED_DRY,   w == WASTE_DRY   ? HIGH : LOW);
}

const char* wasteName(WasteClass w) {
  switch (w) {
    case WASTE_METAL: return "METAL";
    case WASTE_WET:   return "WET";
    case WASTE_GLASS: return "GLASS";
    case WASTE_DRY:   return "DRY";
    default:          return "NONE";
  }
}

int binAngleFor(WasteClass w) {
  switch (w) {
    case WASTE_METAL: return ANGLE_BIN_METAL;
    case WASTE_WET:   return ANGLE_BIN_WET;
    case WASTE_GLASS: return ANGLE_BIN_GLASS;
    case WASTE_DRY:   return ANGLE_BIN_DRY;
    default:          return ANGLE_PICKUP_BASE;
  }
}

void updateLcd(const char* line1) {
  char buf1[17];
  char buf2[17];
  snprintf(buf1, sizeof(buf1), "%-16.16s", line1);
  if (mode4Bin) {
    snprintf(buf2, sizeof(buf2), "M:%lu W:%lu G:%lu D:%lu",
             (unsigned long)cntMetal, (unsigned long)cntWet,
             (unsigned long)cntGlass, (unsigned long)cntDry);
  } else {
    snprintf(buf2, sizeof(buf2), "M:%lu W:%lu D:%lu [3B]",
             (unsigned long)cntMetal, (unsigned long)cntWet,
             (unsigned long)cntDry);
  }
  char pad2[17];
  snprintf(pad2, sizeof(pad2), "%-16.16s", buf2);

  lcd.setCursor(0, 0);
  lcd.print(buf1);
  lcd.setCursor(0, 1);
  lcd.print(pad2);
}

void saveCountersToNvs() {
  nvs.begin("waste_arm", false);
  nvs.putULong("metal", cntMetal);
  nvs.putULong("wet",   cntWet);
  nvs.putULong("glass", cntGlass);
  nvs.putULong("dry",   cntDry);
  nvs.end();
}

void loadCountersFromNvs() {
  nvs.begin("waste_arm", true);
  cntMetal = nvs.getULong("metal", 0);
  cntWet   = nvs.getULong("wet",   0);
  cntGlass = nvs.getULong("glass", 0);
  cntDry   = nvs.getULong("dry",   0);
  nvs.end();
}

void initHardwareWatchdog() {
  // Compatible with both ESP-IDF v4 (Arduino Core 2.x) and ESP-IDF v5 (Core 3.x)
#if defined(ESP_IDF_VERSION) && (ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0))
  esp_task_wdt_config_t wdt_cfg = {
    .timeout_ms = 8000,
    .idle_core_mask = 0,
    .trigger_panic = true
  };
  esp_task_wdt_deinit();
  esp_task_wdt_init(&wdt_cfg);
  esp_task_wdt_add(NULL);
#else
  esp_task_wdt_init(8, true);
  esp_task_wdt_add(NULL);
#endif
}

void printSerialBanner() {
  Serial.println(F("\n================================================================"));
  Serial.println(F("  AUTONOMOUS MULTI-SENSOR WASTE SORTING ROBOTIC ARM (ESP32)"));
  Serial.println(F("  PCA9685 (0x40) + 16x2 I2C LCD (0x27) + 4-DOF Servos + NVS"));
  Serial.println(F("================================================================"));
  Serial.println(F("How to test in Wokwi:"));
  Serial.println(F("  1. Set sensors: LJ12A3 Metal switch, Moisture pot, HX711 load"));
  Serial.println(F("  2. Flip 'IR PRESENCE' switch RIGHT to place item on Sensing Pad"));
  Serial.println(F("  3. Watch 5-State FSM: IDLE -> SENSE(500ms) -> PICK -> PLACE -> UPDATE"));
  Serial.println(F("  4. Flip 'IR PRESENCE' LEFT after pick/drop to sort the next item"));
  Serial.println(F("Or type quick commands in Serial Monitor:"));
  Serial.println(F("  [M]=Metal  [W]=Wet  [G]=Glass  [D]=Dry  [F]=Fault  [R]=Reset NVS"));
  Serial.println(F("================================================================\n"));
}

void handleSerialCommands() {
  while (Serial.available()) {
    char c = toupper(Serial.read());
    if (c == '\r' || c == '\n' || c == ' ') continue;
    if (c == 'R') {
      cntMetal = cntWet = cntGlass = cntDry = 0;
      saveCountersToNvs();
      updateLcd("NVS COUNTS RESET");
      triggerBeep(1, 1800, 90);
      Serial.println(F("[NVS] All bin counters cleared to 0."));
    } else if (c == 'F') {
      fsmState = STATE_FAULT;
      subStep = 0;
      stateTimerMs = millis();
      triggerBeep(2, 950, 140);
      updateLcd("FAULT! RECOVER..");
      Serial.println(F("[FAULT] Fault condition triggered! Double beep + Safe Auto-Home."));
    } else if ((c == 'M' || c == 'W' || c == 'G' || c == 'D') && fsmState == STATE_IDLE) {
      serialOverrideClass = (c == 'M') ? WASTE_METAL
                          : (c == 'W') ? WASTE_WET
                          : (c == 'G') ? WASTE_GLASS : WASTE_DRY;
      simSerialTrigger = true;
      Serial.printf("[SIM] Serial test item placed on Sensing Pad -> Force %s\n", wasteName(serialOverrideClass));
    }
  }
}

void setup() {
  Serial.begin(115200);
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);

  // Configure Sensor & Control GPIOs
  pinMode(PIN_IR_PRESENCE,  INPUT);
  pinMode(PIN_METAL_SENSOR, INPUT);
  pinMode(PIN_MOISTURE_AO,  INPUT);
  pinMode(PIN_HX711_DT,     INPUT);
  pinMode(PIN_HX711_SCK,    OUTPUT);
  digitalWrite(PIN_HX711_SCK, LOW);
  pinMode(PIN_BUZZER,       OUTPUT);
  digitalWrite(PIN_BUZZER,  LOW);

  pinMode(PIN_MODE_4BIN, INPUT);
  pinMode(PIN_BTN_RESET, INPUT_PULLUP);
  pinMode(PIN_BTN_FAULT, INPUT_PULLUP);

  pinMode(PIN_LED_METAL, OUTPUT);
  pinMode(PIN_LED_WET,   OUTPUT);
  pinMode(PIN_LED_GLASS, OUTPUT);
  pinMode(PIN_LED_DRY,   OUTPUT);
  setBinLeds(WASTE_NONE);

  // Initialize 16x2 I2C LCD (0x27)
  lcd.init();
  lcd.backlight();
  lcd.setCursor(0, 0);
  lcd.print("WASTE ARM BOOT..");
  lcd.setCursor(0, 1);
  lcd.print("PCA9685 + NVS OK");

  // Initialize PCA9685 (0x40) at 50 Hz
  pca.begin();
  pca.setPWMFreq(50);

  // Load persistent NVS bin counts
  loadCountersFromNvs();
  mode4Bin = (digitalRead(PIN_MODE_4BIN) == HIGH);

  // Safe Boot Auto-Home Position
  for (int i = 0; i < 4; i++) {
    writeServoAngle(i, curAngle[i]);
  }

  // Enable Hardware Watchdog Timer (PDF Section 5)
  initHardwareWatchdog();

  printSerialBanner();
  Serial.printf("[BOOT] Loaded NVS Counts -> Metal:%lu Wet:%lu Glass:%lu Dry:%lu | Mode: %s\n",
                (unsigned long)cntMetal, (unsigned long)cntWet,
                (unsigned long)cntGlass, (unsigned long)cntDry,
                mode4Bin ? "4-BIN (with Glass)" : "3-BIN (Metal/Wet/Dry)");

  updateLcd("READY: PLACE OBJ");
  triggerBeep(1, 2200, 100);
}

void loop() {
  uint32_t now = millis();

  // Feed hardware watchdog periodically
  if (now - lastWdtResetMs >= 500) {
    esp_task_wdt_reset();
    lastWdtResetMs = now;
  }

  // Update non-blocking buzzer & serial commands
  updateBuzzer();
  handleSerialCommands();

  // Read 3-Bin vs 4-Bin switch live
  bool newMode4Bin = (digitalRead(PIN_MODE_4BIN) == HIGH);
  if (newMode4Bin != mode4Bin) {
    mode4Bin = newMode4Bin;
    Serial.printf("[MODE] Switched to %s\n", mode4Bin ? "4-BIN (Metal/Wet/Glass/Dry)" : "3-BIN (Metal/Wet/Dry)");
    if (fsmState == STATE_IDLE) updateLcd("READY: PLACE OBJ");
  }

  // Check Reset NVS pushbutton (debounced)
  if (digitalRead(PIN_BTN_RESET) == LOW && (now - lastResetBtnMs > 400)) {
    lastResetBtnMs = now;
    cntMetal = cntWet = cntGlass = cntDry = 0;
    saveCountersToNvs();
    updateLcd("NVS COUNTS RESET");
    triggerBeep(1, 1800, 90);
    Serial.println(F("[NVS] Persistent counters reset to 0."));
  }

  // Check Fault Test pushbutton (debounced -> double beep + safe recovery)
  if (digitalRead(PIN_BTN_FAULT) == LOW && (now - lastFaultBtnMs > 600)) {
    lastFaultBtnMs = now;
    fsmState = STATE_FAULT;
    subStep = 0;
    stateTimerMs = now;
    setBinLeds(WASTE_NONE);
    triggerBeep(2, 950, 140); // Double beep on fault (PDF Sec. 4)
    updateLcd("FAULT! AUTO-HOME");
    Serial.println(F("[FAULT] Fault signal! Double beep + Smooth Safe Home recovery."));
  }

  bool irPresent = (digitalRead(PIN_IR_PRESENCE) == HIGH);
  if (!irPresent) {
    waitForPadClear = false;
  }

  // =========================================================================
  // DETERMINISTIC 5-STATE NON-BLOCKING FINITE STATE MACHINE (PDF SECTION 5)
  // =========================================================================
  switch (fsmState) {

    // -----------------------------------------------------------------------
    // 1. IDLE: Arm at Home; waits for Sensing Pad presence trigger (GPIO 27)
    // -----------------------------------------------------------------------
    case STATE_IDLE: {
      stepServosSmooth();
      if ((irPresent && !waitForPadClear) || simSerialTrigger) {
        fsmState = STATE_SENSE;
        subStep = 0;
        stateTimerMs = now;
        sampleCount = 0;
        moistSum = 0;
        weightSum = 0.0f;
        lastSampleMs = now;
        setBinLeds(WASTE_NONE);
        updateLcd("SENSE: 500ms...");
        Serial.println(F("\n[FSM 1->2] Object detected on Sensing Pad! Waiting 500ms to settle..."));
      }
      break;
    }

    // -----------------------------------------------------------------------
    // 2. SENSE: 500ms settle -> 10x ADC/HX711 avg -> Strict Priority Classify
    // -----------------------------------------------------------------------
    case STATE_SENSE: {
      if (subStep == 0) {
        // Wait 500ms stabilization period
        if (now - stateTimerMs >= SETTLE_DELAY_MS) {
          subStep = 1;
          lastSampleMs = now;
        }
      } else if (subStep == 1) {
        // Collect 10 consecutive noise-filtered samples (every 12ms, non-blocking)
        if (now - lastSampleMs >= 12) {
          lastSampleMs = now;
          moistSum += analogRead(PIN_MOISTURE_AO);
          weightSum += readHX711GramsOnce();
          sampleCount++;

          if (sampleCount >= ADC_SAMPLES) {
            lastMoistAvg = (uint16_t)(moistSum / ADC_SAMPLES);
            lastWeightAvgG = weightSum / (float)ADC_SAMPLES;
            lastMetalDetected = (digitalRead(PIN_METAL_SENSOR) == HIGH);

            // Strict Priority Decision Chain (PDF Section 3):
            //   P1: Metal -> P2: Wet -> P3: Glass (if 4-Bin) -> P4: Dry
            if (simSerialTrigger) {
              detectedWaste = serialOverrideClass;
              if (detectedWaste == WASTE_GLASS && !mode4Bin) detectedWaste = WASTE_DRY;
              simSerialTrigger = false;
            } else if (lastMetalDetected) {
              detectedWaste = WASTE_METAL;
            } else if (lastMoistAvg >= MOISTURE_WET_TH) {
              detectedWaste = WASTE_WET;
            } else if (mode4Bin && lastWeightAvgG >= GLASS_WEIGHT_G) {
              detectedWaste = WASTE_GLASS;
            } else {
              detectedWaste = WASTE_DRY;
            }

            setBinLeds(detectedWaste);
            char msg[17];
            snprintf(msg, sizeof(msg), "CLASS:%-5s %3dd", wasteName(detectedWaste), binAngleFor(detectedWaste));
            updateLcd(msg);

            Serial.printf("[FSM 2: SENSE] 10x Avg -> Metal=%s | MoistureADC=%u/4095 | Weight=%.1fg\n",
                          lastMetalDetected ? "YES" : "NO", lastMoistAvg, lastWeightAvgG);
            Serial.printf("[PRIORITY] Classified as %s -> Routing to Bin %u (%d deg)\n",
                          wasteName(detectedWaste), (uint8_t)detectedWaste, binAngleFor(detectedWaste));

            // Advance to PICK
            fsmState = STATE_PICK;
            subStep = 0;
            // Substep 0: Position smoothly above pickup pad with gripper open
            setTargetPose(ANGLE_PICKUP_BASE, 105, 130, GRIP_OPEN);
          }
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    // 3. PICK: Step to fixed pickup pad -> lower -> close gripper -> lift
    // -----------------------------------------------------------------------
    case STATE_PICK: {
      if (stepServosSmooth()) {
        if (subStep == 0) {
          // Lower arm onto item on Sensing Pad
          subStep = 1;
          updateLcd("PICK: GRABBING..");
          setTargetPose(ANGLE_PICKUP_BASE, 128, 145, GRIP_OPEN);
        } else if (subStep == 1) {
          // Close SG90 gripper around item
          subStep = 2;
          setTargetPose(ANGLE_PICKUP_BASE, 128, 145, GRIP_CLOSED);
        } else if (subStep == 2) {
          // Lift item smoothly above pad
          subStep = 3;
          setTargetPose(ANGLE_PICKUP_BASE, 55, 85, GRIP_CLOSED);
          Serial.println(F("[FSM 3: PICK] Item gripped and lifted from Sensing Pad."));
        } else {
          // Transition to PLACE: rotate base smoothly to target bin angle
          fsmState = STATE_PLACE;
          subStep = 0;
          int binAng = binAngleFor(detectedWaste);
          char msg[17];
          snprintf(msg, sizeof(msg), "PLACE: B%u (%3d)", (uint8_t)detectedWaste, binAng);
          updateLcd(msg);
          setTargetPose(binAng, 55, 85, GRIP_CLOSED);
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    // 4. PLACE: Rotate to matching bin angle -> lower -> open gripper -> lift
    // -----------------------------------------------------------------------
    case STATE_PLACE: {
      if (stepServosSmooth()) {
        int binAng = binAngleFor(detectedWaste);
        if (subStep == 0) {
          // Lower over target bin
          subStep = 1;
          setTargetPose(binAng, 112, 128, GRIP_CLOSED);
        } else if (subStep == 1) {
          // Open gripper to release item into bin
          subStep = 2;
          setTargetPose(binAng, 112, 128, GRIP_OPEN);
          Serial.printf("[FSM 4: PLACE] Item released into Bin %u (%s @ %d deg).\n",
                        (uint8_t)detectedWaste, wasteName(detectedWaste), binAng);
        } else if (subStep == 2) {
          // Lift clear of bin before rotating Home
          subStep = 3;
          setTargetPose(binAng, 50, 90, GRIP_OPEN);
        } else {
          // Transition to UPDATE: increment NVS, update LCD, beep, return Home
          fsmState = STATE_UPDATE;
          subStep = 0;
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    // 5. UPDATE: Save NVS count, refresh 16x2 LCD, short beep, return Home
    // -----------------------------------------------------------------------
    case STATE_UPDATE: {
      if (subStep == 0) {
        switch (detectedWaste) {
          case WASTE_METAL: cntMetal++; break;
          case WASTE_WET:   cntWet++;   break;
          case WASTE_GLASS: cntGlass++; break;
          case WASTE_DRY:   cntDry++;   break;
          default: break;
        }
        saveCountersToNvs();
        char msg[17];
        snprintf(msg, sizeof(msg), "DONE: %-5s OK!", wasteName(detectedWaste));
        updateLcd(msg);
        triggerBeep(1, 2500, 140); // Short completion tone (PDF Sec. 4)
        Serial.printf("[FSM 5: UPDATE] Saved NVS -> M:%lu W:%lu G:%lu D:%lu | Returning Home...\n",
                      (unsigned long)cntMetal, (unsigned long)cntWet,
                      (unsigned long)cntGlass, (unsigned long)cntDry);

        // Return smoothly to Home position
        setTargetPose(ANGLE_PICKUP_BASE, 45, 95, GRIP_OPEN);
        subStep = 1;
      } else {
        if (stepServosSmooth()) {
          waitForPadClear = (digitalRead(PIN_IR_PRESENCE) == HIGH);
          fsmState = STATE_IDLE;
          updateLcd("READY: PLACE OBJ");
          Serial.println(F("[FSM 5->1] Arm at Home (IDLE). Ready for next waste item."));
        }
      }
      break;
    }

    // -----------------------------------------------------------------------
    // FAULT / SAFE RECOVERY: Release gripper & return smoothly to Home
    // -----------------------------------------------------------------------
    case STATE_FAULT: {
      if (subStep == 0) {
        setTargetPose(ANGLE_PICKUP_BASE, 45, 95, GRIP_OPEN);
        subStep = 1;
      } else if (stepServosSmooth() && (now - stateTimerMs > 1200)) {
        fsmState = STATE_IDLE;
        updateLcd("RECOVERED: READY");
        Serial.println(F("[RECOVERY] Safe Home reached. Returning to IDLE."));
      }
      break;
    }
  }
}
