/**
 * Body tools for the duck: what the model may call, and what each call hands back.
 *
 * Three rules shape everything here (MOTION-EYES-PLAN §2):
 *   D-1  tools take intent (near/far, left/right), never velocity;
 *   D-3  every call returns numbers the caller can check (metres, radians, ms, volts);
 *   D-10 the read-only tools exist with motion switched off -- battery and sense need no
 *        servo power and no `robot.enable`, only the robotd subscribe stream and health.
 *
 * Motion tools only exist when `motion.enabled && motion.tool` (D-4). The model cannot
 * call what is not in its tool list, which is the whole point of a list.
 *
 * `duck_battery` hands the model the sentence to say (§6.2, D-11): the duck says the battery
 * as money -- 「还剩七块七毛二，还够走。」 -- and the digits are formed in moneyWords(), not
 * by the model. The model is told to say it as it is.
 */
import { batteryLine } from '../robot/battery.js'

const EMPTY = { type: 'object', properties: {}, required: [] }

const text = (t, details) => ({ content: [{ type: 'text', text: t }], details })

/** Pick an enum value, falling back to the default; stray fields and {} are normal. */
const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt)

/** @param {any} sense from Robot.sense() */
export function senseText(sense) {
  // The model gets the sentence, not the volts (D-11): what it may say about the battery is
  // the money line; the numbers stay in `details`, which the model never sees.
  const parts = []
  if (sense.fallen) parts.push('摔倒检测：已摔倒（safety.fallen=true）')
  const b = sense.battery
  parts.push(b?.ok ? `电量：${batteryLine(b)}` : '电量：没读到')
  const tof = sense.tof
  if (tof?.ok) parts.push(`前方 ToF：中心 ${tof.center_mm} mm，最近 ${tof.min_mm} mm，${tof.near_cells} 格在 200 mm 内`)
  else parts.push(`前方 ToF：没读到`)
  if (sense.odom) parts.push(`里程：位置 (${sense.odom.position.join(', ')})，朝向 ${sense.odom.yaw} rad`)
  if (sense.head) parts.push(`头：pitch ${sense.head.pitch}，yaw ${sense.head.yaw}`)
  parts.push(`状态流 ${Math.round(sense.state_age_ms)} ms 前`)
  return parts.join('；')
}

export function makeSenseTool(robot) {
  return {
    name: 'duck_sense',
    label: '感觉一下',
    // quietBefore: the brain drops any text streamed before this call (brain.js). The tool
    // takes well under a second; a spoken 「我感觉一下」 doubles the wait and says nothing.
    quietBefore: true,
    description:
      "Feel the duck's body and what is right in front of it, without moving and without taking a "
      + 'picture: the distance ahead (ToF), whether it has fallen, its battery, where it is. '
      + 'Use for 「前面有没有东西」「你摔了没」 and before any step, to know what is ahead. '
      + 'Call it FIRST and say nothing before it -- no 「我感觉一下」, no 「我看看」: the answer comes right after and the user should hear only that. '
      + 'Never moves anything.',
    parameters: EMPTY,
    prepareArguments: () => ({}),
    execute: async () => {
      const sense = await robot.sense()
      return text(senseText(sense), sense)
    },
  }
}

export function makeBatteryTool(robot, values) {
  return {
    name: 'duck_battery',
    label: '看电量',
    // quietBefore: the brain drops any text streamed before this call (brain.js).
    quietBefore: true,
    description:
      "Read the duck's battery right now. When the user asks about 电, 电量, 钱, 还剩多少, 钱够不够, "
      + 'call this FIRST -- say nothing before the call, no 「我瞅一眼电量」, no 「我看看」, not even a short '
      + 'phrase: the call takes a moment and the user should hear only the answer. Then say the sentence '
      + 'in `说` exactly as given -- it already has the number and the consequence. Do not add volts, '
      + 'percent, minutes or explanations; do not make up a number. If `说` says 读不到, repeat that and nothing else.',
    parameters: EMPTY,
    prepareArguments: () => ({}),
    execute: async () => {
      const b = await robot.battery()
      const speech = batteryLine(b, { moneySpeech: values['battery.moneySpeech'] !== false })
      return text(`说：${speech}`, { ...b, speech })
    },
  }
}

/** Motion tools: one call = one step, no loops. Only built when motion is on. */
export function makeMotionTools(robot, values) {
  if (!robot?.motion || values['motion.tool'] === false) return []
  const howFar = {
    type: 'string',
    enum: ['near', 'far'],
    description: 'near ≈ 15 cm, far ≈ 30 cm. Default near. Nothing goes further in one step.',
  }
  const direction = {
    type: 'string',
    enum: ['left', 'right'],
    description: 'Which way. Default left.',
  }
  const say = (r, verb) => {
    if (!r.ok) {
      const why = {
        'battery-volts': '电量过闸门线以下，今天少动', 'battery-percent': '电量过闸门线以下，今天少动',
        fallen: '摔倒检测触发，先不动', limp: '舵机处于卸力状态，不动', 'picked-up': '被拿起来了，不动',
        'state-stale': '状态流断了，不敢动', cooldown: '上一步刚停，歇一下', budget: '这一段的步数预算用完了',
        'tof-margin': '前面太近，不往前走', 'limit-duration': '走到时间上限被刹停', busy: '上一步还没停稳',
      }[r.stopped_by] ?? `没走（${r.stopped_by}）`
      return `${why}。`
    }
    if (verb === 'turn') return `转了 ${r.yaw_rad} rad（目标 ${r.plan.targetRad}），用了 ${r.ms} ms，${r.stopped_by === 'target' ? '到位停下' : '时间到了停下'}。`
    return `${verb}了 ${r.moved_m} m（前进分量 ${r.fwd_m}，侧向分量 ${r.lat_m}，目标 ${r.plan.targetM} m），偏航 ${r.yaw_rad} rad，用了 ${r.ms} ms，${r.stopped_by === 'target' ? '到位停下' : '时间到了停下'}。`
  }
  const run = (intent, verb) => async (_id, p) => {
    const r = await robot.motion.step(intent(p ?? {}))
    return text(say(r, verb), r)
  }
  return [
    {
      name: 'duck_approach',
      label: '往前走一步',
      description: 'Take ONE step forward (near ≈ 15 cm, far ≈ 30 cm). Stops by itself. Call duck_sense first if anything might be right in front of the duck. One call = one step; do not chain.',
      parameters: { type: 'object', properties: { how_far: howFar }, required: [] },
      prepareArguments: (a) => ({ how_far: pick(a?.how_far, ['near', 'far'], 'near') }),
      execute: run((p) => ({ kind: 'approach', size: p.how_far }), '往前走'),
    },
    {
      name: 'duck_back_off',
      label: '退一步',
      description: 'Take ONE step backward (near ≈ 15 cm, far ≈ 30 cm). Reversing drifts sideways on this duck; keep steps near unless told otherwise.',
      parameters: { type: 'object', properties: { how_far: howFar }, required: [] },
      prepareArguments: (a) => ({ how_far: pick(a?.how_far, ['near', 'far'], 'near') }),
      execute: run((p) => ({ kind: 'back_off', size: p.how_far }), '往后退'),
    },
    {
      name: 'duck_turn',
      label: '转个方向',
      description: 'Turn in place. small ≈ 0.4 rad, big ≈ 0.9 rad. Overshoots by about 0.1 rad. One call = one turn.',
      parameters: { type: 'object', properties: { direction, size: { type: 'string', enum: ['small', 'big'] } }, required: [] },
      prepareArguments: (a) => ({ direction: pick(a?.direction, ['left', 'right'], 'left'), size: pick(a?.size, ['small', 'big'], 'small') }),
      execute: run((p) => ({ kind: 'turn', side: p.direction, size: p.size }), 'turn'),
    },
    {
      name: 'duck_sidestep',
      label: '侧移一步',
      description: 'Take ONE sideways step (≈ 15 cm). Side-slip is the duck\'s weakest gait (14-19 % efficiency, drifts); prefer turn-then-walk unless the user asked for a sidestep.',
      parameters: { type: 'object', properties: { direction }, required: [] },
      prepareArguments: (a) => ({ direction: pick(a?.direction, ['left', 'right'], 'left') }),
      execute: run((p) => ({ kind: 'sidestep', side: p.direction, size: 'near' }), '往侧边挪'),
    },
  ]
}
