import { useState } from 'react';
import { ArrowLeft, Loader2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/primitives/ErrorNotice';
import { SecretField, TextField } from '@/components/primitives/Field';
import { Panel } from '@/components/primitives/Panel';
import { api } from '@/lib/api';
import { describeError, type DescribedError } from '@/lib/errors';
import { useAppStore } from '@/store/useAppStore';

/**
 * Sign in to Scramble.
 *
 * Two steps, because the account has two: credentials, then the code. The second step only appears
 * when the daemon says `needsVerification` — it is never shown speculatively, and never asks for
 * the password again. Neither value is kept in this window after the request goes out.
 */
export function LoginScreen(): React.JSX.Element {
  const refresh = useAppStore((s) => s.refresh);
  const status = useAppStore((s) => s.status);

  const [stage, setStage] = useState<'credentials' | 'code'>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | undefined>(undefined);

  const signIn = async (): Promise<void> => {
    if (email.trim() === '' || password === '') return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.login(email.trim(), password);
      setPassword(''); // the window has no further use for it
      if (!res.ok || res.data === undefined) {
        setError(describeError(res.error));
        return;
      }
      if (res.data.needsVerification) {
        setStage('code');
        return;
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const verify = async (): Promise<void> => {
    if (code.trim() === '') return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await api.loginVerify(code.trim());
      setCode('');
      if (!res.ok) {
        setError(describeError(res.error));
        return;
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-h-full place-items-center p-8">
      <Panel className="w-full max-w-sm p-6">
        <div className="mb-5 flex items-center gap-2.5">
          <span className="border-line text-signal grid size-8 place-items-center rounded-lg border">
            <ShieldCheck className="size-4" />
          </span>
          <div>
            <h1 className="text-ink text-md font-semibold tracking-tight">Sign in to Scramble</h1>
            <p className="text-ink-3 text-2xs">
              {status?.host === undefined
                ? 'The daemon has no session yet.'
                : `The daemon on ${status.host} has no session yet.`}
            </p>
          </div>
        </div>

        {stage === 'credentials' ? (
          <div className="space-y-3">
            <TextField
              label="Email"
              value={email}
              onChange={setEmail}
              type="email"
              inputMode="email"
              autoFocus
              placeholder="you@example.com"
            />
            <SecretField
              label="Password"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              onSubmit={() => void signIn()}
            />
            {error !== undefined ? <ErrorNotice error={error} /> : null}
            <Button className="w-full" size="sm" disabled={busy || email.trim() === '' || password === ''} onClick={() => void signIn()}>
              {busy ? <Loader2 className="size-3 animate-spin" /> : null}
              Sign in
            </Button>
            <p className="text-ink-3 text-2xs leading-relaxed">
              Your credentials go to the daemon, which holds the session. This window never stores them,
              and your vault passphrases are separate — Scramble never sees those.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <TextField
              label="Verification code"
              value={code}
              onChange={setCode}
              mono
              inputMode="numeric"
              autoFocus
              placeholder="123456"
              // `scramble-cli` only prints "2FA Code:" - it never says WHERE the code comes from, and
              // an account can use an authenticator app instead of mail. Claiming "Sent to <email>"
              // was wrong for exactly that account (reported 2026-10-02), so say only what is true.
              hint="The 6-digit code for your Scramble account - from your authenticator app, or the one Scramble sent you."
            />
            {error !== undefined ? <ErrorNotice error={error} /> : null}
            <Button className="w-full" size="sm" disabled={busy || code.trim() === ''} onClick={() => void verify()}>
              {busy ? <Loader2 className="size-3 animate-spin" /> : null}
              Verify and continue
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="w-full"
              disabled={busy}
              onClick={() => {
                setStage('credentials');
                setCode('');
                setError(undefined);
              }}
            >
              <ArrowLeft className="size-3" /> Back
            </Button>
          </div>
        )}
      </Panel>
    </div>
  );
}
