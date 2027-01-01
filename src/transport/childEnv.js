/**
 * The environment a child process gets, built from configuration.
 *
 * This file exists because of a class of bug that no unit test catches on its own: the config
 * loader puts `.env` into an object, and the shell helpers read the *environment*. A key that
 * arrives via `duck-ai/.env` is therefore invisible to every script we spawn, unless someone
 * writes the mapping. `Board` had that mapping for the SSH variables; the Bluetooth helper did
 * not, so `start airpods` died with "no headset MAC address" on a machine where the MAC was
 * sitting in `.env` the whole time. It survived the migration only because the MAC used to be
 * hardcoded inside the script.
 *
 * So: one mapping, used by every spawn site. Adding a variable that scripts read means adding
 * it here once, and `test/childEnv.test.js` asserts the whole table.
 */

/**
 * @param {Record<string, any>} values config values (the `cfg.values` object)
 * @param {Record<string,string>} [extra] per-call additions, win over config
 * @returns {Record<string,string>} a copy: callers hand this straight to `spawn`
 */
export function childEnv(values = {}, extra = {}) {
  const env = { ...process.env }
  const set = (key, value) => {
    // Only overwrite when there IS a value. An empty config key must not blank out a variable
    // the operator exported in their shell: `.env` wins where it speaks, but silence is not a
    // statement, and "" would have meant "this program wins with nothing".
    const s = value === undefined || value === null ? '' : String(value)
    if (s !== '') env[key] = s
  }

  // The board: every shell helper reaches it through the same library, which requires these.
  set('DUCK_HOST', values['board.host'])
  set('DUCK_USER', values['board.user'])
  set('DUCK_SSH_PORT', values['board.port'])
  set('DUCK_SSH_MUX', values['transport.mux'] ? '1' : '0')
  set('DUCK_CM_TTL', values['transport.cmTtl'])
  set('DUCK_CONNECT_TIMEOUT', values['transport.connectTimeout'])
  set('DUCKVOL', values['audio.volume'])
  if (values['board.askpass']) env.DUCK_ASKPASS = String(values['board.askpass'])
  // The bundled askpass helper prints this instead of containing a password, which is the only
  // reason the helper can live in a git repository. Passed explicitly rather than left ambient:
  // a child of a test runner or a timer unit inherits whatever happens to be exported, and
  // "ssh asked for a password" is a miserable thing to debug.
  if (values['board.sudoPassword']) env.DUCK_SUDO_PASSWORD = String(values['board.sudoPassword'])

  // The services, whose addresses are installation facts and so have no code defaults.
  set('DUCK_ASR_API_URL', values['asr.api.url'])
  set('DUCK_TTS_URL', values['tts.url'])

  // Physical facts about this duck's peripherals. The MAC used to live inside bt_ensure.sh;
  // a script should describe the protocol, and which earphones one bird owns is not protocol.
  set('DUCK_BT_MAC', values['headset.mac'])

  // Where the VAD model lives, so a spawned worker resolves the same directory the parent did
  // instead of falling back to its own default and loading a second copy from another install.
  set('DUCK_ASR_DIR', values['asr.modelDir'])

  return { ...env, ...extra }
}
