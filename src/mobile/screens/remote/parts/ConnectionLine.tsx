/**
 * A17: one line above the remote pages that says how the phone reaches the
 * computer: on Wi-Fi, over the internet, reconnecting, or not reachable
 * (asleep or LU closed). Reconnecting runs by itself (remote/reconnect.ts);
 * "Try now" only skips the wait.
 */
import { LINE_TEXT, connectionLine, useReconnect } from '../../../remote/reconnect'
import { sharesChats } from '../../../remote/sharedChats'
import { ENGINE_TEXT } from '../../../remote/remoteErrors'
import { REMOTE_STRINGS as S } from '../../../strings/remote'
import { Button, Spinner } from '../../../ui'
import { remote, useRemote } from './session'

export function ConnectionLine() {
  const status = useRemote((s) => s.status)
  const connection = useRemote((s) => s.connection)
  const attempts = useReconnect((s) => s.attempts)
  const lanBlocked = useRemote((s) => s.lanBlocked)
  // Shared chats run on the computer with whatever it uses there, also a cloud
  // model: a local engine that did not start says so in the turn that needs it.
  const engine = useRemote((s) => (s.engine && 'failed' in s.engine && sharesChats(s.features) ? null : s.engine))
  const kind = connectionLine({ status, connection, attempts, engine })
  if (!kind) return null
  const text = engine && 'phase' in engine && kind === 'engine-loading' ? ENGINE_TEXT[engine.phase] : LINE_TEXT[kind]
  return (
    <div className="m-remote-line" role="status" aria-label={S.line.label} data-testid="m-remote-line" data-state={kind}>
      {kind === 'reconnecting' || kind === 'engine-loading' ? <Spinner label={text} /> : <i className="m-remote-dot" data-state={kind} aria-hidden="true" />}
      <span className="m-grow">
        <span data-testid="m-remote-line-text">{text}</span>
        {/* The computer's Wi-Fi is blocked (its firewall): the phone came over the internet instead. */}
        {kind === 'internet' && lanBlocked ? (
          <span className="m-cap m-remote-line-hint" data-testid="m-remote-line-lan-blocked">
            {S.line.lanBlocked}
          </span>
        ) : null}
        {kind === 'engine-failed' && engine && 'failed' in engine ? (
          <span className="m-cap m-remote-line-hint" data-testid="m-remote-line-engine-reason">
            {engine.failed}
          </span>
        ) : null}
      </span>
      {kind === 'engine-failed' ? (
        <Button compact onPress={() => void remote().wakeEngine()} testid="m-remote-line-wake">
          {S.line.retryNow}
        </Button>
      ) : null}
      {kind === 'unreachable' ? (
        <Button compact onPress={() => void remote().verifyConnection()} testid="m-remote-line-retry">
          {S.line.retryNow}
        </Button>
      ) : null}
    </div>
  )
}
