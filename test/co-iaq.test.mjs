import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSim, copdAlarm, comboAlarm, hap, co, read, restoredFromDisk } from './helpers/sim.mjs'
import * as types from '../dist/kidde-api/types.js'

const C = hap.Characteristic
const S = hap.Service

const air = (a) => a.getService(S.AirQualitySensor)
const value = (service, type) => service.getCharacteristic(type).value

test('a COPD-WF/AQ becomes a CO sensor with air quality, temperature and humidity', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [copdAlarm(301, 'Office')]
  const { api, accessory } = await sim.boot()

  assert.deepEqual(api.registered.map((a) => a.displayName), ['Office'])
  const office = accessory('Office')
  assert.equal(office.getService(S.SmokeSensor), undefined, 'no smoke sensor on a CO alarm')

  const coSensor = office.getService(S.CarbonMonoxideSensor)
  assert.ok(coSensor.isPrimaryService, 'the CO sensor is the main service')
  assert.equal(coSensor.displayName, 'Office', 'and carries the plain name')
  assert.equal(co(office).value, C.CarbonMonoxideDetected.CO_LEVELS_NORMAL)
  assert.equal(value(coSensor, C.CarbonMonoxideLevel), 0)
  assert.equal(value(coSensor, C.StatusFault), C.StatusFault.NO_FAULT)

  assert.equal(value(air(office), C.AirQuality), C.AirQuality.GOOD)
  assert.equal(value(air(office), C.VOCDensity), 1622, '355 ppb at 4.57 µg/m³ per ppb')
  assert.equal(air(office).displayName, 'Office Air Quality')
  // HAP rounds to its 0.1 step counted from -270, which leaves float noise
  const celsius = value(office.getService(S.TemperatureSensor), C.CurrentTemperature)
  assert.ok(Math.abs(celsius - 19.6) < 1e-9, `temperature ${celsius}`)
  assert.equal(value(office.getService(S.HumiditySensor), C.CurrentRelativeHumidity), 47, 'whole percent')

  const info = office.getService(S.AccessoryInformation)
  assert.equal(
    info.getCharacteristic(C.Model).value,
    'Smart CO + Air Quality Alarm (COPDLQW)',
    'the model number on the box, not the cloud name COPD-WF/AQ',
  )
  assert.equal(info.getCharacteristic(C.FirmwareRevision).value, '1.0.2')
  assert.equal(
    office.getService(S.Battery).getCharacteristic(C.StatusLowBattery).value,
    C.StatusLowBattery.BATTERY_LEVEL_NORMAL,
  )
  assert.ok(sim.logged(/"Office" is still calibrating its air quality sensor \(about 48 hours left\)/))
  assert.ok(sim.logged(/Found 1 alarm at 1 location \(1 in HomeKit\)/))
})

test('CO from a COPD-WF/AQ alerts; the low-level CO warning is only logged', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [copdAlarm(301, 'Office')]
  const { accessory, poll } = await sim.boot()
  const office = accessory('Office')

  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { low_co_alarm: true, co_ppm: 15 })]
  await poll()
  assert.equal(co(office).value, C.CarbonMonoxideDetected.CO_LEVELS_NORMAL, 'no HomeKit alert below the threshold')
  assert.ok(sim.logged(/\[warn\] "Office" reports a low level of carbon monoxide \(15 ppm\)/))

  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { co_alarm: true, co_ppm: 70 })]
  await poll()
  assert.equal(co(office).value, C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
  assert.equal(await read(co(office)), C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
  assert.ok(sim.logged(/CARBON MONOXIDE ALARM: "Office" is reporting CO \(70 ppm\)/))
  assert.ok(sim.logged(/Low carbon monoxide warning cleared on "Office"/))

  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { iaq_state: 'Ready' })]
  await poll()
  assert.equal(co(office).value, C.CarbonMonoxideDetected.CO_LEVELS_NORMAL)
  assert.ok(sim.logged(/"Office" finished calibrating its air quality sensor/))

  // Some models report "Calibrating" rather than "Learning"
  assert.equal(types.isIaqLearning({ iaq_state: 'Calibrating' }), true)
  assert.equal(types.isIaqLearning({ iaq_state: 'Normal' }), false)
  assert.equal(types.iaqLearnHoursLeft({ iaq_learn_countdown: 2 }), 2)
})

test('air quality readings follow Kidde, and an air quality fault stays off the CO sensor', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [copdAlarm(301, 'Office')]
  const { accessory, poll } = await sim.boot()
  const office = accessory('Office')
  const coSensor = office.getService(S.CarbonMonoxideSensor)

  sim.kidde.devices[1] = [
    copdAlarm(301, 'Office', {
      overall_iaq_status: 'Poor',
      iaq: { value: 180, status: 'Poor' },
      tvoc: { value: 20_000, status: 'Poor', Unit: 'ppb' },
      humidity: { value: 61, status: 'Moderate', Unit: '%RH' },
      fault_iaq: 4,
    }),
  ]
  await poll()
  assert.equal(value(air(office), C.AirQuality), C.AirQuality.POOR)
  assert.equal(value(air(office), C.VOCDensity), 50_000, 'clamped to the raised maximum')
  assert.equal(value(office.getService(S.HumiditySensor), C.CurrentRelativeHumidity), 61)
  assert.equal(value(air(office), C.StatusFault), C.StatusFault.GENERAL_FAULT)
  assert.equal(value(coSensor, C.StatusFault), C.StatusFault.NO_FAULT, 'the CO sensor is unaffected')
  assert.ok(sim.logged(/"Office" reports a fault: air quality sensor fault \(4\)/))

  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { overall_iaq_status: 'Smoky', iaq: {}, healthy_air: { score: 55, category: 'Smoky' } })]
  await poll()
  assert.equal(value(air(office), C.AirQuality), C.AirQuality.FAIR, 'an unknown word falls back to the score')
  assert.equal(sim.countLogged(/Unrecognized air quality rating "Smoky"/), 1)

  const missing = copdAlarm(301, 'Office')
  delete missing.iaq_temperature
  sim.kidde.devices[1] = [missing]
  await poll()
  const temperature = office.getService(S.TemperatureSensor).getCharacteristic(C.CurrentTemperature)
  assert.deepEqual(await read(temperature), { status: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE })
})

test('an offline COPD-WF/AQ shows No Response on every sensor', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { offline: true })]
  const { accessory } = await sim.boot()
  const office = accessory('Office')
  const failure = { status: hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE }
  assert.deepEqual(await read(co(office)), failure)
  assert.deepEqual(await read(air(office).getCharacteristic(C.AirQuality)), failure)
  assert.deepEqual(await read(office.getService(S.HumiditySensor).getCharacteristic(C.CurrentRelativeHumidity)), failure)
})

test('a restored smoke alarm from an older version keeps its smoke sensor without a capability list', async (t) => {
  const sim = createSim(t)
  const doc = comboAlarm(101, 'Kitchen')
  sim.kidde.devices[1] = [doc]
  const first = await sim.boot()
  first.api.handlers.shutdown?.()
  const old = restoredFromDisk(first.accessory('Kitchen'))
  delete old.context.hasSmoke
  delete old.context.hasIaq

  const bare = { ...doc }
  delete bare.capabilities
  delete bare.smoke_alarm
  bare.model = 'unknownmodel'
  sim.kidde.devices[1] = [bare]
  const second = await sim.boot({ cached: [old] })
  assert.equal(second.api.registered.length, 0, 'the same accessory, not a new one')
  assert.ok(old.getService(S.SmokeSensor), 'the smoke sensor is kept')
  assert.ok(old.getService(S.CarbonMonoxideSensor), 'and so is the CO sensor')
})

test('device kinds and readings from Kidde documents', () => {
  assert.deepEqual(types.detectKinds(copdAlarm(1, 'A')), { smoke: false, co: true, iaq: true })
  const noCaps = copdAlarm(1, 'A')
  delete noCaps.capabilities
  delete noCaps.cap_sensor
  assert.deepEqual(types.detectKinds(noCaps), { smoke: false, co: true, iaq: true }, 'known by its model')
  const noReadings = copdAlarm(1, 'A')
  for (const key of ['capabilities', 'cap_sensor', 'iaq', 'iaq_temperature', 'humidity', 'tvoc']) delete noReadings[key]
  assert.deepEqual(
    types.detectKinds(noReadings),
    { smoke: false, co: true, iaq: false },
    'known by its model, but no air quality sensors without readings',
  )
  // A co_alarm field alone, without a capability list, is not a CO alarm
  assert.deepEqual(types.detectKinds({ model: 'somehub', co_alarm: false }), { smoke: false, co: false, iaq: false })
  assert.deepEqual(
    types.detectKinds({ model: 'EssWFAC', co_alarm: false }),
    { smoke: true, co: true, iaq: false },
    'a smoke model keeps its CO fallback',
  )
  assert.equal(types.isSupported({ smoke: false, co: false, iaq: true }), false)
  assert.equal(types.modelName({ model: 'COPD-WF/AQ' }), 'COPDLQW')
  assert.equal(types.modelName({ model: 'EssWFAC' }), 'EssWFAC', 'other models keep their Kidde name')

  assert.equal(types.temperatureC({ iaq_temperature: { value: 68, Unit: 'F' } }), 20)
  assert.equal(types.humidityPercent({ humidity: { value: 140 } }), undefined)
  assert.equal(types.tvocPpb({ tvoc: { value: 10, Unit: 'mg/m3' } }), undefined, 'only ppb is converted')
  assert.equal(types.airQualityLevel({ overall_iaq_status: 'Moderate' }), 'fair')
  assert.equal(types.airQualityLevel({ iaq: { status: 'Excellent' } }), 'excellent')
  assert.equal(types.airQualityLevel({}), 'unknown')
  assert.deepEqual(types.iaqFaultReasons({ fault_iaq: 0 }), [])
  assert.deepEqual(types.faultReasons(copdAlarm(1, 'A', { fault_iaq: 2 })), [], 'not a fault of the CO sensor')
})

test('sensors gained while running are added, and gaining one never drops another', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [comboAlarm(101, 'Kitchen')] // smoke + CO, no air quality readings yet
  const { accessory, poll, api } = await sim.boot()
  const kitchen = accessory('Kitchen')
  assert.equal(air(kitchen), undefined, 'no air quality sensors before Kidde sends readings')

  // One unusual answer: air quality readings arrive, but the capability list omits CO
  const { iaq, iaq_temperature, humidity, tvoc, overall_iaq_status, healthy_air } = copdAlarm(0, 'x')
  const readings = { iaq, iaq_temperature, humidity, tvoc, overall_iaq_status, healthy_air }
  sim.kidde.devices[1] = [comboAlarm(101, 'Kitchen', { capabilities: ['smoke', 'iaq'], ...readings })]
  await poll()
  assert.ok(air(kitchen), 'the air quality sensors are added')
  assert.ok(kitchen.getService(S.TemperatureSensor) && kitchen.getService(S.HumiditySensor))
  assert.ok(kitchen.getService(S.SmokeSensor).isPrimaryService, 'the smoke sensor stays the main service')
  assert.ok(kitchen.getService(S.CarbonMonoxideSensor), 'the CO sensor is kept')
  assert.equal(api.registered.length, 1, 'still one accessory')

  // And the CO sensor still raises its alert
  sim.kidde.devices[1] = [comboAlarm(101, 'Kitchen', { co_alarm: true, ...readings })]
  await poll()
  assert.equal(co(kitchen).value, C.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
})

test('a device listed without capabilities is not taken for a CO alarm because of a co_alarm field', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [{ id: 401, label: 'Mystery', model: 'somehub', co_alarm: false, battery_state: 'ok' }]
  const { api } = await sim.boot()
  assert.equal(api.registered.length, 0, 'no phantom CO sensor')
})

test('smoke reported by a CO alarm without a smoke sensor is flagged, not logged as a smoke alarm', async (t) => {
  const sim = createSim(t)
  sim.kidde.devices[1] = [copdAlarm(301, 'Office')]
  const { accessory, poll } = await sim.boot()
  sim.kidde.devices[1] = [copdAlarm(301, 'Office', { hardwire_smoke: true })]
  await poll()
  assert.ok(!sim.logged(/SMOKE ALARM/), 'no smoke alarm line for an alarm HomeKit shows no smoke on')
  assert.ok(sim.logged(/\[error\] "Office" is reporting smoke, but Kidde lists no smoke sensor for it/))
  assert.equal(accessory('Office').getService(S.SmokeSensor), undefined)
})

