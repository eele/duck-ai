/**
 * Microphone selection (probe P3 in the plan).
 *
 * The detection commands are lifted from asr/scripts/duck_audio_lib.sh, which has
 * been running against this board for weeks: `find_bluez` greps pactl for a
 * bluez_input source that is not a monitor, `find_mic` falls back to the
 * Built-in line, and `ensure_mic` makes the chosen node the default with wpctl.
 * Keeping the same greps means the server agrees with the shell tools by
 * construction instead of by coincidence.
 *
 * Priority (requirement F4): Bluetooth headset mic first, onboard MEMS mic as
 * fallback. Measured reason: AirPods over HFP mSBC gives CER 0.0% on the baseline
 * sentences, the onboard mic sits at a +1.5 dB SNR floor with CER 10.5%.
 */

// A plain SSH session has no XDG_RUNTIME_DIR, and without it pactl/wpctl cannot
// reach the PipeWire socket at all: detection then reports "no microphone", which
// is wrong in a way that is very hard to notice. Every probe sets it explicitly.
const RTD = 'export XDG_RUNTIME_DIR=/run/user/1000; '

// The onboard codec on this board is aic3104 (Default Sink says
// alsa_output.platform-sound-aic3104); the older es8326 name from the vendor
// image is kept in the alternation because images differ between units.
const BLUEZ_GREP = RTD + 'pactl list short sources | grep -i bluez_input | grep -v monitor | head -1 | cut -f2'
const ONBOARD_GREP =
  RTD + "pactl list short sources | grep -viE 'monitor' | grep -iE 'aic3104|es8326|built-in|analog|alsa_input' | head -1 | cut -f2"

/** @typedef {'airpods'|'onboard'|'none'} MicChoice */

/**
 * @param {import('../transport/pool.js').Board} board
 * @returns {Promise<{mic: MicChoice, bluez: string, onboard: string, note: string}>}
 */
export async function detectMic(board) {
  const bluez = (await board.exec(BLUEZ_GREP, { label: 'mic.bluez' })).text
  const onboard = (await board.exec(ONBOARD_GREP, { label: 'mic.onboard' })).text
  if (bluez) return { mic: 'airpods', bluez, onboard, note: 'headset mic present' }
  if (onboard) return { mic: 'onboard', bluez, onboard, note: 'no headset link; onboard MEMS mic' }
  return { mic: 'none', bluez, onboard, note: 'no input source at all' }
}

/**
 * Force a choice, mirroring ensure_mic in duck_audio_lib.sh. Returns the node id
 * that ended up default so the caller can log it.
 * @param {'airpods'|'onboard'} want
 */
export async function useMic(board, want) {
  const grep = want === 'airpods' ? BLUEZ_GREP : ONBOARD_GREP
  const name = (await board.exec(grep, { label: `mic.use.${want}` })).text
  if (!name) return { ok: false, node: '', note: `${want} source not found` }
  // wpctl needs the numeric id, so take the id column of the matching node name.
  // pactl names are unique but wpctl needs the numeric node id, so read it from
  // the Sources block instead of grepping the whole document (the same number
  // appears in Clients and Devices and would be picked up by a naive grep).
  const id = (await board.exec(
    RTD + `wpctl status | awk '/Sources:/{f=1;next} /Source endpoints:/{f=0} f' | grep -m1 -F "${name.split('.').pop()}" | grep -oE '[0-9]+' | head -1`,
    { label: 'mic.id' },
  )).text
  if (!id) return { ok: false, node: name, note: 'could not resolve wpctl id' }
  const r = await board.exec(RTD + `wpctl set-default ${id}`, { label: 'mic.default' })
  return { ok: r.code === 0, node: `${id}/${name}`, note: r.code === 0 ? 'default source set' : 'wpctl set-default failed' }
}
