/**
 * The deaf wait: an exclusive headset session that has no microphone yet, and stays alive
 * until it gets one.
 *
 * Two decisions live here and nowhere else.
 *
 * (1) WHY we are still waiting is a reported fact, not a mood. There are two ways to be
 * without a headset microphone and they need different things from the operator: no node at
 * all (put the earbuds on, or drop the link on the phone), or a node that exists and cannot
 * be measured through (the link parked on a2dp-sink -- the one real fault left in this area).
 * The first bounded version collapsed both into one timeout line and then exited, so the
 * interesting case looked exactly like the boring one.
 *
 * (2) An unbounded wait is only dangerous when it is SILENT. The console is the only log sink
 * (F14), so a live process that says nothing cannot be told apart from a dead one; the
 * heartbeat below is what buys "wait forever" its safety. It also re-states the one thing this
 * session took from the machine -- the onboard microphone is muted by us until the session
 * ends -- because an operator who walked away ten minutes ago has no other way to find out
 * that the room microphone is off because of a duck.
 */

const BLUZA = /^bluez_input/

/**
 * What to tell a person whose headset node is present but was refused. One sentence, and only
 * ever about the reason the router actually gave - the heartbeat used to guess "profile stuck on
 * a2dp-sink" for every refusal, and a healthy mSBC link whose uplink had not opened yet was
 * told to go fix a profile that was already right.
 *
 * @param {{reason?: string, kind?: string}|null} d - the router's last refusal
 * @returns {string}
 */
export function refusalHint(d) {
  if (!d) return '等探针窗口结束再看原因'
  switch (d.reason) {
    case 'digital_zero':
      return '链路在、但耳机送来的是数字零：把两只都塞实（AirPods 入耳检测不过时麦是静音的），并确认手机没抢走它；守护轮询会再量'
    case 'no_audio':
      return '节点在了但还没读到数据：等几秒，守护轮询会再量'
    case 'deader_than_current':
      return '耳机比现在用的麦还安静：戴上再说，或确认没被手机抢走'
    case 'exclusive_conflict':
      return '要求只走耳机，所以不换板载麦；要用板载麦请 start onboard'
    default:
      return `router 说：${d.reason || d.kind || '未知'}`
  }
}

/**
 * @param {{
 *   cfg: object, log: object, cap: {child?: object, src?: string}, router?: object,
 *   gate: object|null, lastNodes?: () => string[], want: string, waitS: number,
 *   write?: (line: string) => void, sleep?: (ms: number) => Promise<void>, now?: () => number,
 * }} deps - `write`, `sleep` and `now` are the seams the tests use; production takes stdout,
 * real timers and the wall clock.
 */
export function startDeafWait(deps) {
  const { cfg, log, cap, router, gate, want, waitS } = deps
  const write = deps.write ?? ((s) => process.stdout.write(s))
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const nodes = deps.lastNodes ?? (() => [])
  const now = deps.now ?? (() => Date.now())
  const beatMs = Math.max(1, Number(cfg.values['listen.waitBeatS']) || 30) * 1000
  const infinite = waitS < 0
  const began = now()
  const until = infinite ? Infinity : began + waitS * 1000
  let timedOut = false
  let lastKey = ''

  /** Which of the two waits this is, from what the node stream last reported.
   *
   * `nodes()` is contracted to return an array of node names. When it does not, that is a wiring
   * bug and it used to be a fatal one: the watcher's event payload `{ added, removed, known }` was
   * handed in here once, and `nodes(...).filter is not a function` ended the process at 19:12:15 on
   * the board, taking the session with it. A heartbeat is not allowed to be the thing that kills a
   * conversation, so an unreadable shape now reports itself as its own state instead of throwing.
   */
  const state = () => {
    const raw = nodes()
    if (!Array.isArray(raw)) {
      return {
        state: 'node_list_unreadable',
        detail: [`type=${Array.isArray(raw?.known) ? 'payload(known=' + raw.known.length + ')' : typeof raw}`],
        reason: 'nodes() 返回的不是名字数组',
        hint: '接线 bug（心跳拿到的是事件载荷，不是在线节点列表）——去看 mic.events 那行报了什么',
      }
    }
    const bt = raw.filter((n) => BLUZA.test(String(n)))
    if (!bt.length) {
      return {
        state: 'no_headset_node',
        detail: [],
        reason: '',
        hint: '戴上耳机、或在手机上把这条链路断开（入向连接不需要 duck 出手）',
      }
    }
    // The node exists and the router has not committed it, which means the router measured it
    // and had a reason. If it has not given one yet, say exactly that rather than inventing a
    // diagnosis for a probe window that is still open.
    const d = router?.lastRefusal?.() ?? null
    return {
      state: 'node_present_unusable',
      detail: bt.slice(0, 3),
      reason: d ? `${d.kind || 'refused'}${d.reason ? ':' + d.reason : ''}` : 'router 还没给出原因（探针窗口可能还没结束）',
      // The hint follows the reason the router actually gave. A live run with a healthy mSBC link
      // and the uplink not yet open was told "profile 多半停在 a2dp-sink" - a wrong diagnosis,
      // and one that would have sent the user to change a profile that was already right.
      hint: refusalHint(d),
    }
  }

  const elapsedS = () => Math.round((now() - began) / 1000)

  const announce = () => {
    write(
      '⏳ 现在没有耳机麦，耳朵是空的（独占模式不换板载麦）。'
      + (infinite ? '一直等，直到它出现（只有 Ctrl-C 会停）：' : `最多等 ${waitS}s：`)
      + '戴上耳机、或在手机上断开这条链路，节点一出现就会自动接上（这期间 duck 说得出话，只是听不到）\n'
      + `   每 ${Math.round(beatMs / 1000)}s 报一次它在等什么；板载麦这期间由本会话静音（退出时自动恢复）；`
      + '要 duck 自己去 connect：DUCK_BT_ENSURE=1；改用板载麦：Ctrl-C 后 start onboard\n',
    )
  }

  const beat = () => {
    const s = state()
    log.info?.('mic.wait_beat', {
      want,
      waited_s: elapsedS(),
      state: s.state,
      inputs: nodes().length,
      // `inputs` counts every input node (the built-in mic is one, always); this one lists only
      // the earbud ones, which is the question being waited on. Called `nodes` until a beat read
      // `inputs=1 nodes=[]` and looked like a contradiction.
      headset_nodes: s.detail,
      onboard_gate: gate ? 'muted by this session' : 'not gated',
      reason: s.reason,
      bounded: !infinite,
    })
    const line = `⏳ 等了 ${elapsedS()}s，耳朵还是空的：`
      + (s.state === 'no_headset_node'
        ? '这块板上没有耳机输入节点。继续等。'
        : `耳机输入节点在，但量不过（${s.reason}）。继续等，不会退回板载麦。`)
    // The periodic line is the proof of life; the instruction only travels with a change of
    // WHAT we are waiting for, because four lines repeating one instruction read as four
    // different problems. Keyed on state+reason, never on the printed line: the line carries
    // the elapsed seconds and therefore differs every single beat.
    const key = s.state + '|' + s.reason
    const changed = key !== lastKey
    lastKey = key
    const showHint = changed || s.state === 'node_present_unusable'
    write(line + (showHint ? `\n   ${s.hint}\n` : '\n'))
  }

  const run = async () => {
    let beats = 1 // the announcement above is beat one
    for (;;) {
      await sleep(250)
      if (cap.child) break
      if (now() - began >= beats * beatMs) {
        beats += 1
        beat()
      }
      if (!infinite && now() >= until && !cap.child) {
        timedOut = true
        break
      }
    }
    return now() - began
  }

  return { run, announce, state, timedOut: () => timedOut, infinite }
}
