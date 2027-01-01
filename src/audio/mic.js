import { pickBluezSource } from '../listen/audioSource.js'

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
// Same query as listen/asr.js BT_SOURCE_QUERY, and the same picker. Two greps that each pick
// "a" bluez node in their own way is how `doctor` can report a healthy headset while the
// session captures a different (dead) node, so both sides now ask the same question and let
// pickBluezSource answer it.
const BLUEZ_GREP =
  RTD + "pactl list sources short | awk '$2 ~ /^bluez_input/ && $2 !~ /monitor/ {print $1 \"\\t\" $2}'"
const ONBOARD_GREP =
  RTD + "pactl list short sources | grep -viE 'monitor' | grep -iE 'aic3104|es8326|built-in|analog|alsa_input' | head -1 | cut -f2"

/** @typedef {'airpods'|'onboard'|'none'} MicChoice */

/**
 * @param {import('../transport/pool.js').Board} board
 * @returns {Promise<{mic: MicChoice, bluez: string, onboard: string, note: string}>}
 */
export async function detectMic(board) {
  const raw = (await board.exec(BLUEZ_GREP, { label: 'mic.bluez' })).text
  const picked = pickBluezSource(String(raw || '').split('\n').map((x) => x.trim()).filter(Boolean))
  const bluez = picked.src
  const onboard = (await board.exec(ONBOARD_GREP, { label: 'mic.onboard' })).text
  if (bluez) {
    return {
      mic: 'airpods', bluez, onboard, bluez_all: picked.all, bluez_by: picked.by,
      note: picked.all.length > 1 ? `headset mic present (${picked.all.length} nodes, took ${picked.by})` : 'headset mic present',
    }
  }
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
  const raw = (await board.exec(grep, { label: `mic.use.${want}` })).text
  const name = want === 'airpods'
    ? pickBluezSource(String(raw || '').split('\n').map((x) => x.trim()).filter(Boolean)).src
    : String(raw || '').trim().split('\n').filter(Boolean).pop() ?? ''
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

/**
 * Close one source at the PipeWire level, by name.
 *
 * `start airpods` asks for the headset channel and nothing else. Refusing to *route* to the
 * onboard mic is most of that, but not all of it: any other process on the board, or a
 * mis-targeted pw-record, can still hear through the onboard source while the session believes
 * it is listening through the earbuds. Muting the source removes the ambiguity -- and unlike
 * routing state it is visible on the board itself (`pactl list sources`), so the next person
 * to debug audio there sees the same fact the duck acted on.
 *
 * The readback is not decoration: pactl exits 0 for things it did not apply.
 */
export async function setSourceMuted(board, name, muted, { label } = {}) {
  const q = `'${String(name).replace(/'/g, `'\\''`)}'`
  const r = await board.exec(RTD + `pactl set-source-mute ${q} ${muted ? 1 : 0}`, { label: label || (muted ? 'mic.gate' : 'mic.ungate') })
  const back = await board.exec(RTD + `pactl get-source-mute ${q}`, { label: 'mic.mute.readback' })
  const text = String(back.text || '').trim()
  const isMuted = /Mute:\s*yes/i.test(text)
  return { ok: r.code === 0 && isMuted === !!muted, muted: isMuted, name, text: text.slice(0, 90) }
}

/** The onboard capture node, by name. Never by index: ids change on reboot. */
/**
 * The onboard capture node, by name. Never by index: ids change on reboot.
 * Trimmed, because the grep answers with a newline and a name with a newline in it is a
 * command that silently does nothing to the device anyone is asking about.
 */
export async function onboardSourceName(board) {
  return String((await board.exec(ONBOARD_GREP, { label: 'mic.onboard.name' })).text || '').trim()
}

/**
 * Clear a mute a previous session may have left behind. A session killed by SIGKILL never
 * reaches its cleanup, and a permanently muted onboard mic is the worst possible thing to
 * leave on a board that hears through it by default -- so every session that is NOT exclusive
 * starts by taking the gate off, and says so when it finds one.
 */
export async function ensureOnboardUnmuted(board, { log } = {}) {
  const name = await onboardSourceName(board)
  if (!name) return { ok: false, why: 'no_onboard_source' }
  const back = await board.exec(RTD + `pactl get-source-mute '${name}'`, { label: 'mic.mute.read' })
  if (!/Mute:\s*yes/i.test(String(back.text || ''))) return { ok: true, wasMuted: false, name }
  const r = await setSourceMuted(board, name, false)
  log?.warn?.('mic.onboard.ungated', {
    name,
    ok: r.ok,
    note: '上一次会话（多半是被 SIGKILL 的）把板载麦静音了，已打开',
  })
  return { ok: r.ok, wasMuted: true, name }
}

/**
 * Gate the onboard mic for an exclusive headset session. Returns a handle whose `release()`
 * puts the board back; callers must call it on every exit path, including SIGINT.
 */
export async function gateOnboardMic(board, { log } = {}) {
  const name = await onboardSourceName(board)
  if (!name) return { ok: false, name: '', async release() { return { ok: true, why: 'nothing_to_do' } } }
  const r = await setSourceMuted(board, name, true)
  log?.[r.ok ? 'info' : 'warn']?.('mic.onboard.gated', {
    name,
    ok: r.ok,
    readback: r.text,
    note: r.ok ? '独占耳机模式：板载麦已静音，只有耳机这一条收音通道' : '没能静音板载麦：独占只是路由层面的，日志里这条要管',
  })
  return {
    ok: r.ok,
    name,
    async release() {
      const back = await setSourceMuted(board, name, false)
      log?.info?.('mic.onboard.ungated', { name, ok: back.ok, note: '会话结束，板载麦恢复' })
      return back
    },
  }
}

/**
 * Kill the board-side capture streams pointed at one named node, and say how many went.
 *
 * Why this exists: when the node a stream was linked to is destroyed (headset disconnected),
 * the stream does not die with it -- it keeps delivering EXACT zeros, and because the
 * re-created node comes back under the SAME name, the router has nothing to switch to. The
 * session then stands on a dead stream, reads zeros, and accuses the headset of being deaf.
 * The only repair is a new stream, and a new stream is only honest if the old one is really
 * gone: pw-record on this board ignores SIGTERM (ops-log 06 #91), so `capture.stop()` alone
 * can leave it attached.
 *
 * The pattern is bracketed (`[p]w-record`) so the shell running pkill cannot match itself, and
 * the node name is validated first: it goes into a regex, and a node name is not input to trust.
 */
export async function reapStaleCapture(board, src, { log, reason = '' } = {}) {
  const node = String(src ?? '').trim()
  if (!/^[A-Za-z0-9._-]+$/.test(node)) {
    log?.warn?.('mic.reap.rejected', { src: node.slice(0, 80), reason, note: '节点名不合格式，不拿去当 pkill 模式' })
    return { ok: false, killed: 0, why: 'bad_node_name' }
  }
  const pat = `[p]w-record --target ${node}`
  const before = Number.parseInt(String((await board.exec(`pgrep -fc ${JSON.stringify(pat)}`, { label: 'mic.reap.count' })).text ?? '').trim(), 10)
  const r = await board.exec(`pkill -9 -f ${JSON.stringify(pat)}`, { label: 'mic.reap' })
  const killed = Number.isFinite(before) ? before : 0
  log?.[(killed ? 'warn' : 'info')]?.('mic.reap', { src: node, reason, matched: killed, exit: r.code })
  return { ok: r.code === 0 || r.code === 1, killed }
}
