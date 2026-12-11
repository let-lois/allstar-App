import { useEffect, useState } from 'react'
import { describeError } from '../lib/errors'
import { Button } from '../components/ui/Button'
import { Field } from '../components/ui/Input'
import { apiAgentKeys, apiCreateAgentKey, apiRevokeAgentKey, type AgentKeyDTO } from '../lib/http'
import { liveToken } from '../lib/session'
import { relative } from '../lib/format'

/**
 * Keys for the agent API — the company's own software reading what reps do and
 * writing CRM updates back (docs/AGENT_API.md).
 *
 * Shaped like the webhook URL above it, because it is the same kind of thing: a
 * credential, not a setting.
 *
 * **Shown once.** The key is in the response that made it and nowhere else; the
 * server keeps only a hash. So it is displayed until the admin dismisses it,
 * with a copy button and plain words that it will not be shown again, and the
 * list afterwards shows the last four characters — enough to tell two apart.
 *
 * **Revoking is immediate and says so.** A key that leaked has to stop working
 * now, not at the next deploy, and the confirmation names what it will break.
 */
export function AgentKeysPanel() {
  const [keys, setKeys] = useState<AgentKeyDTO[] | null>(null)
  const [name, setName] = useState('')
  const [fresh, setFresh] = useState<{ key: string; name: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    const t = liveToken()
    if (!t) return
    try {
      setKeys((await apiAgentKeys(t)).keys)
    } catch (err) {
      setError(describeError(err, 'Could not load the keys.'))
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const active = (keys ?? []).filter((k) => !k.revokedAt)
  const revoked = (keys ?? []).filter((k) => k.revokedAt)

  return (
    <section className="card p-5">
      <h2 className="text-sm font-bold">Agent API keys</h2>
      <p className="mt-0.5 text-xs leading-relaxed text-ink-mute">
        For your own software — such as an AI assistant that manages your CRM — to read what
        reps do in the field and send CRM updates back. A key acts as you, the admin who made
        it, and stops working if your account is deactivated. Give your developer or agent the
        Agent API guide along with the key.
      </p>

      {fresh && (
        <div className="mt-4 rounded-card border border-warn/50 bg-warn/5 p-3">
          <p className="text-[13px] font-semibold">Key for {fresh.name}</p>
          <p className="mt-2 break-all rounded-card border border-line bg-surface-sunk p-3 font-mono text-[12px] leading-relaxed">
            {fresh.key}
          </p>
          <p className="mt-2 text-xs leading-relaxed text-warn">
            Copy it now — it will not be shown again. Treat it like a password: anyone who has it
            can read your leads and change them.
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(fresh.key)
                  setCopied(true)
                } catch {
                  setCopied(false)
                }
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setFresh(null)
                setCopied(false)
              }}
            >
              I have saved it
            </Button>
          </div>
        </div>
      )}

      {active.length > 0 && (
        <ul className="mt-4 divide-y divide-line-soft border-t border-line-soft">
          {active.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-[13px]">
              <div>
                <p className="font-semibold">
                  {k.name} <span className="font-mono text-ink-mute">{k.hint}</span>
                </p>
                <p className="text-xs text-ink-mute">
                  Made {relative(k.createdAt)}
                  {k.createdBy ? ` by ${k.createdBy}` : ''} ·{' '}
                  {k.lastUsedAt ? `last used ${relative(k.lastUsedAt)}` : 'never used'}
                </p>
              </div>
              {confirmingId === k.id ? (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-ink-soft">Anything using it stops at once.</span>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmingId(null)}>
                    Keep
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={async () => {
                      const t = liveToken()
                      if (!t) return
                      setBusy(true)
                      setError(null)
                      try {
                        await apiRevokeAgentKey(t, k.id)
                        setConfirmingId(null)
                        await load()
                      } catch (err) {
                        setError(describeError(err, 'Could not revoke the key.'))
                      } finally {
                        setBusy(false)
                      }
                    }}
                  >
                    Revoke
                  </Button>
                </div>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => setConfirmingId(k.id)}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault()
          const t = liveToken()
          if (!t || !name.trim()) return
          setBusy(true)
          setError(null)
          try {
            const res = await apiCreateAgentKey(t, name.trim())
            setFresh({ key: res.key, name: res.apiKey.name })
            setCopied(false)
            setName('')
            await load()
          } catch (err) {
            setError(describeError(err, 'Could not make a key.'))
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="min-w-[14rem] flex-1">
          <Field
            label="New key"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder="What will use it, e.g. CRM assistant"
          />
        </div>
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>
          Make a key
        </Button>
      </form>

      {error && <p className="mt-2 text-xs font-medium text-bad">{error}</p>}
      {revoked.length > 0 && (
        <p className="mt-3 text-xs text-ink-mute">
          {revoked.length === 1 ? '1 revoked key no longer works.' : `${revoked.length} revoked keys no longer work.`}
        </p>
      )}
    </section>
  )
}
