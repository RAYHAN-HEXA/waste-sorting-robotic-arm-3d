// Complete Hardware Engineering & Pinout Spec verbatim from
// Waste_Sorting_Robotic_Arm_Project_Guide.pdf

export const COMPONENTS = {
  ESP32: {
    chip: 'U1: ESP32',
    name: 'U1: ESP32 DevKit V1 (ESP32-WROOM-32)',
    role: 'Standalone Embedded Controller · 5-State FSM · Sensor Fusion · NVS Logging · Hardware WDT',
    safety: true,
    note: 'নন-ব্লকিং millis() টাইমার ভিত্তিক ৫-স্টেট FSM চালায় (কোনো delay() লুপ নেই)। হার্ডওয়্যার ওয়াচডগ টাইমার (WDT) চালু থাকে এবং পাওয়ার রিসেটের পরও NVS ফ্ল্যাশে প্রতিটি বিনের কাউন্ট সংরক্ষিত থাকে।',
    pins: [
      ['GPIO 21 / 22', 'Shared I2C Bus — SDA (21) & SCL (22) → PCA9685 (0x40) + LCD (0x27)'],
      ['GPIO 27', 'IR Obstacle Presence Sensor OUT (3.3V, External INT / Debounced)'],
      ['GPIO 26', 'LJ12A3 Inductive Metal Sensor OUT (Protected ≤3.3V via PC817 Opto)'],
      ['GPIO 34', 'Moisture / Raindrop Pad AO (ADC1_CH6 — avoids Wi-Fi ADC2 conflict, 10× Avg)'],
      ['GPIO 32 / 33', 'HX711 24-Bit Load Cell Amplifier — DT (32) & SCK (33) for Optional Glass Bin'],
      ['GPIO 25', 'Active Piezo Buzzer Drive (via BC547/2N2222 NPN buffer + 1kΩ)'],
      ['VIN / 3V3 / GND', 'Logic 5V Rail + Onboard 3.3V LDO · Linked to Star Common GND']
    ],
    cam: 'mcu'
  },
  PCA9685: {
    chip: 'U2: PCA9685',
    name: 'U2: PCA9685 16-Channel 12-Bit I2C PWM Driver',
    role: 'Hardware 50 Hz Servo PWM Generator (I2C Address 0x40) · Clean Servo Power Distribution',
    safety: true,
    note: 'আইসোলেটেড এক্সটার্নাল 5V 4A–5A সাপ্লাই সরাসরি PCA9685 এর সবুজ V+ টার্মিনালে যুক্ত হয় — কখনোই ESP32-এর 5V পিন থেকে সার্ভো চালানো যাবে না, অন্যথায় ব্রাউনআউট ও MCU রিসেট হবে।',
    pins: [
      ['SDA / SCL', 'ESP32 GPIO 21 / GPIO 22 (Shared I2C Bus, 4.7kΩ pull-ups to 3.3V)'],
      ['VCC / GND', 'Logic 3.3V from ESP32 · Star Common GND Linked'],
      ['V+ Terminal', 'External 5V 4A–5A Servo PSU + 1000µF/16V Bulk Decoupling Cap'],
      ['CH 0 (PWM0)', 'M1: Base Rotation MG996R (0° Pad · 40° Metal · 85° Wet · 130° Glass · 170° Dry)'],
      ['CH 1 (PWM1)', 'M2: Shoulder Joint MG996R (High-Torque Lift & Reach)'],
      ['CH 2 (PWM2)', 'M3: Elbow Joint MG996R (Forearm Elevation & Dip)'],
      ['CH 3 (PWM3)', 'M4: Gripper SG90 / MG90S (Open 30° ↔ Closed 118°)']
    ],
    cam: 'mcu'
  },
  ARM4DOF: {
    chip: '4-DOF ARM',
    name: '4-DOF Acrylic / Metal Pick-and-Place Robotic Arm',
    role: '3× MG996R High-Torque Servos + 1× SG90/MG90S Micro Gripper Servo',
    safety: false,
    note: 'স্মুথ ট্র্যাজেক্টরি ইন্টারপোলেশন: প্রতিটি সার্ভো প্রতি ১৫–২০ ms-এ ১–২° করে মুভ করে। এতে হঠাৎ কারেন্ট স্পাইক হয় না এবং হালকা ওয়েস্ট আইটেম গ্রিপার থেকে ছিটকে পড়ে না।',
    pins: [
      ['Base (Ch 0)', 'MG996R — 0° Pickup · 40° Metal · 85° Wet · 130° Glass · 170° Dry'],
      ['Shoulder (Ch 1)', 'MG996R — Smooth lift/reach between Sensing Pad & Sorting Bins'],
      ['Elbow (Ch 2)', 'MG996R — Vertical clearance over bin rim before release'],
      ['Gripper (Ch 3)', 'SG90/MG90S — Precision dual-claw grip (Open 30° / Closed 118°)']
    ],
    cam: 'arm'
  },
  IRPAD: {
    chip: 'S1: IR PAD',
    name: 'S1: IR Obstacle Presence Module (or HC-SR04)',
    role: 'Arrival Detection & 500 ms Stabilization Trigger on Stationary Sensing Pad',
    safety: false,
    note: 'ওয়েস্ট আইটেম পিকআপ জোনে পড়ার সাথে সাথেই IR সেন্সর ট্রিগার করে এবং ফার্মওয়্যার ৫০০ ms অপেক্ষা করে যাতে আইটেমটি সেন্সর সারফেসের ওপর স্থির হয়ে বসে।',
    pins: [
      ['VCC', '+3.3V Logic Rail'],
      ['GND', 'Star Common GND'],
      ['OUT', 'ESP32 GPIO 27 (Debounced Digital / External Interrupt)']
    ],
    cam: 'pad'
  },
  LJ12A3: {
    chip: 'S2: LJ12A3',
    name: 'S2: LJ12A3-4-Z/BX Inductive Proximity Sensor',
    role: 'Priority 1 — Metal Detection (Iron, Steel, Aluminum Cans, Coins, Bolts)',
    safety: true,
    note: 'সর্বোচ্চ প্রায়োরিটি (Priority 1): ভেজা মেটাল বা স্যাঁতসেঁতে ক্যান এলেও যাতে সঠিকভাবে METAL (Bin 1, 40°) হিসেবে শনাক্ত হয়, তাই সবার আগে LJ12A3 পোল করা হয়।',
    pins: [
      ['Brown (VCC)', 'External 6V–12V DC Auxiliary Rail'],
      ['Blue (GND)', 'Star Common GND (Linked with MCU & Servo PSU)'],
      ['Black (OUT)', 'NPN Output → U4 PC817 Optocoupler / Divider → ESP32 GPIO 26 (≤3.3V)']
    ],
    cam: 'pad'
  },
  OPTO: {
    chip: 'U4: PC817',
    name: 'U4: PC817 Optocoupler / 12V→3.3V Protection Stage',
    role: 'Protects ESP32 3.3V GPIO 26 from LJ12A3 6V–12V Industrial Sensor Signal',
    safety: true,
    note: 'প্রি-ডেমো সেফটি চেক: LJ12A3 সরাসরি GPIO 26-এ লাগালে ESP32 পুড়ে যেতে পারে। PC817 অপ্টোকাপলার (অথবা 10kΩ/4.7kΩ ভোল্টেজ ডিভাইডার) সিগন্যালকে নিরাপদ 3.3V সীমার মধ্যে রাখে।',
    pins: [
      ['Pin 1 (Anode)', '+12V Aux via R1 (1kΩ current-limiting resistor)'],
      ['Pin 2 (Cathode)', 'LJ12A3 Black NPN Open-Collector Output'],
      ['Pin 4 (Collector)', 'ESP32 GPIO 26 + R2 (10kΩ Pull-up to +3.3V)'],
      ['Pin 3 (Emitter)', 'Star Common GND']
    ],
    cam: 'mcu'
  },
  MOISTURE: {
    chip: 'S3: MOIST',
    name: 'S3: Raindrop Plate / Capacitive Moisture Sensor Pad',
    role: 'Priority 2 — Wet Waste Detection (Wet Food, Damp Tissue, Fruit Peel, Liquid)',
    safety: true,
    note: 'পিকআপ প্যাডের ওপর ফ্ল্যাট করে বসানো থাকে। GPIO 34 (ADC1_CH6) ব্যবহার করায় Wi-Fi এর সাথে কোনো কনফ্লিক্ট হয় না। নয়েজ এড়াতে ১০টি ধারাবাহিক ADC রিডিংয়ের গড় (10× Mean) নেওয়া হয়।',
    pins: [
      ['VCC', '+3.3V Logic Rail'],
      ['GND', 'Star Common GND'],
      ['AO (Analog)', 'ESP32 GPIO 34 (12-bit ADC1 · 0–4095 · 10× Moving Average)']
    ],
    cam: 'pad'
  },
  HX711: {
    chip: 'U5: HX711',
    name: 'S4 + U5: 5kg Load Cell + HX711 24-Bit Weight ADC',
    role: 'Priority 3 (Optional 4th Bin) — Separates Dense Glass Vial/Jar from Light Dry Paper/Plastic',
    safety: false,
    note: 'ইঞ্জিনিয়ারিং নোট: সাধারণ ইন্ডাক্টিভ ও ময়েশ্চার সেন্সর স্বচ্ছ কাচ ও শুকনো প্লাস্টিক আলাদা করতে পারে না। সেন্সিং প্যাডের নিচে Load Cell + HX711 বসালে ভারী কাচের বয়াম/বোতল নির্ভুলভাবে Bin 3 (130°)-তে যায়।',
    pins: [
      ['E+ / E- / A- / A+', '4-Wire Wheatstone Strain Gauge Load Cell under Sensing Pad'],
      ['VCC / GND', '+3.3V Logic Rail / Star Common GND'],
      ['DT (Data)', 'ESP32 GPIO 32 (10× Averaged Weight Reading)'],
      ['SCK (Clock)', 'ESP32 GPIO 33']
    ],
    cam: 'pad'
  },
  LCD1602: {
    chip: 'U3: LCD 0x27',
    name: 'U3: 16×2 Character LCD with PCF8574T I2C Backpack',
    role: 'Local Standalone Visual Telemetry — FSM State, Material Class & Persistent NVS Bin Counts',
    safety: false,
    note: 'PCA9685 (0x40)-এর সাথে একই হার্ডওয়্যার I2C বাস (GPIO 21/22) শেয়ার করে। কোনো PC বা সিরিয়াল ক্যাবল ছাড়াই তাৎক্ষণিকভাবে সর্ট করা ক্লাস ও মোট বিন কাউন্ট প্রদর্শন করে।',
    pins: [
      ['VCC / GND', '+5V Logic Rail / Star Common GND'],
      ['SDA', 'ESP32 GPIO 21 (Shared I2C Bus · Address 0x27)'],
      ['SCL', 'ESP32 GPIO 22 (Shared I2C Bus)']
    ],
    cam: 'lcd'
  },
  BUZZER: {
    chip: 'BZ1: BUZZER',
    name: 'BZ1 + Q1: Active Piezo Buzzer + BC547/2N2222 NPN Driver',
    role: 'Local Audio Confirmation Cues (Short Beep on Sort OK · Double Beep on Fault)',
    safety: true,
    note: 'ESP32 GPIO 25-কে নিরাপদ রাখতে 1kΩ বেস রেজিস্টর ও NPN ট্রানজিস্টর (BC547/2N2222) ও 1N4148 ফ্লাইব্যাক ডায়োড দিয়ে বাজার ড্রাইভ করা হয়।',
    pins: [
      ['GPIO 25 → R3 1kΩ', 'NPN Q1 Base Drive'],
      ['BZ1 (+)', '+5V Logic Rail (+ 1N4148 Flyback across coil)'],
      ['BZ1 (-) → Q1 C', 'Switched to Star Common GND via Q1 Emitter']
    ],
    cam: 'lcd'
  },
  PSUDUAL: {
    chip: 'DUAL PSU',
    name: 'Isolated Dual-Rail Power Supply + Star Common GND',
    role: '5V 4A–5A Servo Rail + 5V/3.3V Logic Rail + 12V Inductive Rail (Common GND Linked)',
    safety: true,
    note: 'সবচেয়ে গুরুত্বপূর্ণ হার্ডওয়্যার নিয়ম: ৪টি সার্ভো একসাথে লোড নিলে ২–৪ অ্যাম্পিয়ার কারেন্ট টানে। আলাদা 5V 4A–5A অ্যাডাপ্টার PCA9685 V+-এ দিয়ে শুধু Star Common GND একত্র করলে ESP32 কখনো রিসেট হয় না।',
    pins: [
      ['J1: 5V 4A–5A', 'External Servo Adapter → F1 5A + 1000µF Cap → PCA9685 V+ ONLY'],
      ['J2: 5V Logic', 'Clean USB / 5V 1A → ESP32 VIN + 16×2 LCD + Buzzer'],
      ['J3: 12V Aux', '6V–12V Rail → LJ12A3 Inductive Metal Sensor'],
      ['STAR GND', 'Single-Point Common Ground Linking All 3 Supplies & ESP32']
    ],
    cam: 'power'
  }
};

export const WASTE_PRESETS = {
  metal: {
    id: 'metal',
    label: 'Metal Coin / Can',
    bn: 'মেটাল (কয়েন/বোল্ট/ক্যান)',
    bin: 1,
    cls: 'METAL',
    angle: 40,
    color: 0xd4d4d8,
    accent: '#f59e0b',
    metal: true,
    moistureAdc: 380,
    weightG: 42
  },
  wet: {
    id: 'wet',
    label: 'Wet Fruit Peel',
    bn: 'ভেজা বর্জ্য (ফলের খোসা/টিস্যু)',
    bin: 2,
    cls: 'WET',
    angle: 85,
    color: 0xf97316,
    accent: '#38bdf8',
    metal: false,
    moistureAdc: 3250,
    weightG: 34
  },
  glass: {
    id: 'glass',
    label: 'Dense Glass Vial',
    bn: 'কাচের বোতল / জার',
    bin: 3,
    cls: 'GLASS',
    angle: 130,
    color: 0x34d399,
    accent: '#a855f7',
    metal: false,
    moistureAdc: 420,
    weightG: 125
  },
  dry: {
    id: 'dry',
    label: 'Dry Paper / Cap',
    bn: 'শুকনো কাগজ / প্লাস্টিক ক্যাপ',
    bin: 4,
    cls: 'DRY',
    angle: 170,
    color: 0xe2e8f0,
    accent: '#10b981',
    metal: false,
    moistureAdc: 340,
    weightG: 14
  },
  wet_metal: {
    id: 'wet_metal',
    label: 'Wet Metal Can (P1 Priority)',
    bn: 'ভেজা মেটাল ক্যান (Priority 1 টেস্ট)',
    bin: 1,
    cls: 'METAL',
    angle: 40,
    color: 0x94a3b8,
    accent: '#f59e0b',
    metal: true,
    moistureAdc: 3180,
    weightG: 88
  }
};
