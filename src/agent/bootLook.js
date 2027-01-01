/**
 * The turn the duck takes by itself, once, when a session comes up.
 *
 * Why this is code and not only a persona line: the persona is a list of sentences the model is
 * shown *when a turn happens*, and nothing in this program made a turn happen at startup - the
 * only caller of `brain.say` was `VoiceLoop.handleFinal`, which needs someone to be recognised
 * first. A prompt saying "when you start up, describe the room" is therefore unaddressed mail:
 * no model call exists for it to steer. (Verified by grep: greet/hello/开机 across index.js,
 * loop.js and brain.js returned nothing.) The prompt half of the change still matters - it is
 * what makes the description good - but the wire is what makes it happen.
 */
import { wantsLook } from './persona.js'

/**
 * The synthetic first turn.
 *
 * It has to contain a look keyword (看看) because `Brain.say` attaches a frame only when
 * `wantsLook` recognises the sentence: without one this would be a boot message the duck answers
 * with 「这句没看」, which is the exact persona branch built to catch a question that never asked
 * the eyes. That dependency is asserted at run time below, not just here: the sentence is
 * editable prose and a well-meant rewording would silently stop attaching eyes, green tests and
 * all.
 */
export const BOOT_LOOK_TEXT = '（刚开机）先看看四周，用一两句话说说你现在看到的东西'

/**
 * Say what the duck sees when the session starts. Fire-and-forget by design: nothing about a
 * boot description is important enough to delay the microphone, and nothing about it is allowed to
 * end a session - `brain.say` reaching out to the LLM or the camera can fail, and the failure
 * belongs in a log line, not in the startup path.
 *
 * @param {{brain: object, log?: object, values: object, delayMs?: number,
 *          sleep?: (ms: number) => Promise<void>}} deps
 * @returns {Promise<{ran: boolean, reason?: string, ms?: number}>}
 */
export async function bootLook({ brain, log, values, delayMs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const t0 = Date.now()
  if (values['vision.bootLook'] === false) {
    log?.info?.('brain.boot_look', { ran: false, reason: 'vision.bootLook=false' })
    return { ran: false, reason: 'disabled' }
  }
  // No eyes means the answer would be the persona's 「咱这双眼睛今天不通」 read out at someone who
  // never asked anything. Saying nothing is the correct behaviour, and it is said in the log.
  if (!brain?.camera) {
    log?.info?.('brain.boot_look', { ran: false, reason: 'no_camera' })
    return { ran: false, reason: 'no_camera' }
  }
  if (!wantsLook(BOOT_LOOK_TEXT)) {
    // Reachable only by editing BOOT_LOOK_TEXT. Without this line the edit produces a boot message
    // with no picture and an answer that denies the eyes - indistinguishable from a camera fault
    // from the outside, which is the expensive kind of confusing.
    log?.error?.('brain.boot_look', { ran: false, reason: 'text_no_longer_asks_to_look', text: BOOT_LOOK_TEXT })
    return { ran: false, reason: 'text_no_longer_asks_to_look' }
  }
  const wait = Number(delayMs ?? (Number(values['vision.bootLookDelayS'] ?? 0) * 1000))
  if (wait > 0) await sleep(wait)
  try {
    const r = await brain.say(BOOT_LOOK_TEXT)
    const ms = Date.now() - t0
    log?.info?.('brain.boot_look', {
      ran: true, ms,
      chars: String(brain.lastText ?? '').length,
      // Which of the two things this turn produced: a frame, and speech. A description with
      // vision=seen is the point; vision=failed on a healthy board is the thing to notice.
      vision: brain.visionState ?? '',
      sentences: r?.sentences ?? r?.spoken ?? '',
    })
    return { ran: true, ms }
  } catch (e) {
    // Never rethrow: this runs beside the microphone, and a startup description must not be able to
    // take the session down with it - the rule the deaf-wait heartbeat had to learn the hard way.
    log?.error?.('brain.boot_look.failed', { err: String(e?.message ?? e) })
    return { ran: false, reason: 'threw' }
  }
}
