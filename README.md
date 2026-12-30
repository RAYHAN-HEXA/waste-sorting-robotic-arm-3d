# Autonomous Multi-Sensor Waste Sorting Robotic Arm — 3D Visualizer, IEEE Schematic & Wokwi Simulation

Standalone Pick-and-Place Embedded System for **Metal, Wet, Glass, and Dry** waste segregation built to the exact hardware and firmware specification in [`Waste_Sorting_Robotic_Arm_Project_Guide.pdf`](./Waste_Sorting_Robotic_Arm_Project_Guide.pdf).

## Live Interactive Links

- **Live Wokwi Simulation (ESP32 + Custom PCA9685 Chip + 16×2 I2C LCD + 4-DOF Servos + HX711)**: https://wokwi.com/projects/484820245070804993
- **Live 3D Hardware Visualizer & Verified IEEE Schematic (Vercel)**: https://waste-sorting-robotic-arm-3d.vercel.app

## Features Implemented

### 1. Interactive 3D Hardware Workbench & Schematic Viewer
- **Three.js 4-DOF Robotic Arm** (`3× MG996R` + `1× SG90` gripper) mounted on a live `0°–180°` protractor dial (`0°` Sensing Pad, `40°` Metal, `85°` Wet, `130°` Glass, `170°` Dry).
- **Stationary Sensing Pad**: IR Obstacle Module (`GPIO 27`), LJ12A3 Inductive Metal Proximity (`GPIO 26` via PC817 Optocoupler), flat Raindrop/Moisture Pad (`GPIO 34` ADC1), and under-pad 5 kg Load Cell + HX711 (`GPIO 32/33`) visible in Exploded View.
- **Standalone Benchtop Electronics**: ESP32 DevKit V1, PCA9685 (`0x40`) with isolated external `5V 4A–5A` terminal block, live-updating 3D `16×2 I2C LCD` (`0x27`), Active Piezo Buzzer + NPN driver (`GPIO 25`), and Dual-Rail Power Supply + Star Common GND.
- **Built-in View Switcher & Fullscreen Modal**: Switch seamlessly between `🧊 3D Model` and `📐 Schematic` (zoom/pan + downloadable A2 Landscape vector PDF).
- **Live Simulation Controls**: Drop Metal, Wet, Glass, Dry, or **Wet Metal (Priority 1 test)** items, toggle `4-Bin` vs `3-Bin` mode, toggle isolated power rails, test fault double-beep + WDT safe auto-home, inspect pins by clicking any 3D module, and observe live PWM/ADC/HX711 waveforms.

### 2. Verified IEEE Monochrome Electrical Schematic
- Vector SVG (`assets/Waste_Sorting_Robotic_Arm_Schematic.svg`), 3200px PNG (`assets/Waste_Sorting_Robotic_Arm_Schematic.png`), and A2 Landscape PDF (`assets/Waste_Sorting_Robotic_Arm_Schematic.pdf`).
- Generated reproducibly via `scripts/generate_schematic.py`.

### 3. Full Wokwi Simulation (`wokwi/`)
- `wokwi/sketch.ino`: Deterministic 5-state non-blocking `millis()` FSM (`IDLE → SENSE → PICK → PLACE → UPDATE`), `500 ms` settle timer, `10×` averaged ADC/HX711 sampling, smooth `2°/18 ms` servo trajectory interpolation, ESP32 `Preferences` (NVS) persistent counts, and Hardware Watchdog Timer (`esp_task_wdt`) + safe boot Home recovery.
- `wokwi/pca9685.chip.c` & `wokwi/pca9685.chip.json`: Custom Wokwi C chip emulating the NXP PCA9685 16-channel I2C PWM driver (`0x40`) at 50 Hz (`544–2400 µs`).
- `wokwi/diagram.json` & `wokwi/libraries.txt`: Complete circuit with exact PDF pin assignments.

## ESP32 Reference Wiring Summary

| Module / Signal | ESP32 Pin | Power Rail | Notes |
|---|---|---|---|
| PCA9685 & 16×2 LCD (SDA/SCL) | `GPIO 21` / `GPIO 22` | Logic `3.3V / 5V` | Shared I2C Bus (`PCA9685: 0x40`, `LCD: 0x27`) |
| 4-DOF Arm Servos (Ch 0–3) | `PCA9685 Ch 0–3` | External `5V 4A–5A` | Feed `PCA9685 V+` only; never MCU 5V |
| IR Presence Sensor (OUT) | `GPIO 27` | `3.3V` | External interrupt / debounced trigger |
| LJ12A3 Metal Sensor (OUT) | `GPIO 26` | `6V–12V DC` | PC817 optocoupler / voltage divider ≤ 3.3V |
| Moisture / Raindrop (AO) | `GPIO 34` (ADC1) | `3.3V` | Avoids Wi-Fi ADC2 conflict; `10×` mean avg |
| HX711 Load Cell (DT / SCK) | `GPIO 32` / `GPIO 33` | `3.3V` | Optional 4th-bin glass/dense weight sensor |
| Active Piezo Buzzer | `GPIO 25` | `3.3V` via NPN | Short beep on sort OK; double beep on fault |
