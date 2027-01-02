/**
 * The one function the rest of the program may call on a moving duck: STOP (D-8).
 *
 * The fast loop (plan §7.5.4) and the stop-word path (§5.8) both come through here, and
 * this module is the only thing outside src/robot/ that can reach the body -- it exposes
 * `halt()` and nothing else, so no future caller can "tighten the loop" into commanding
 * motion by accident. Motion goes through the tools in src/agent/tools.js, which take intent.
 *
 * halt() is a no-op unless motion is enabled AND a connection exists: a stop word spoken
 * to a duck that cannot move must not open an ssh tunnel to say so.
 */
export async function halt(brain, reason = 'stop-word') {
  const robot = brain?.robot
  if (!robot || !robot.motionEnabled) return { halted: false, why: 'motion-disabled' }
  if (!robot.connected) return { halted: false, why: 'not-connected' }
  return robot.halt(reason)
}
