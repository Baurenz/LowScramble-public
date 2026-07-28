import { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

/**
 * A settings row: label, one line of explanation, control on the right.
 *
 * The description does one job — say what changes when you touch the control — and never doubles
 * as marketing or as the label.
 */
export function FieldRow({
  label,
  description,
  htmlFor,
  control,
  className,
}: {
  label: string;
  description?: React.ReactNode;
  htmlFor?: string;
  control: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('flex items-start justify-between gap-6 py-3', className)}>
      <div className="min-w-0 flex-1">
        {htmlFor === undefined ? (
          <p className="text-ink text-xs font-medium">{label}</p>
        ) : (
          <Label htmlFor={htmlFor} className="text-ink text-xs font-medium">
            {label}
          </Label>
        )}
        {description !== undefined ? (
          <p className="text-ink-3 mt-0.5 text-2xs leading-relaxed">{description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{control}</div>
    </div>
  );
}

/** A labelled input with optional helper text, used across the dialogs. */
export function TextField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = 'text',
  autoFocus = false,
  mono = false,
  inputMode,
  disabled = false,
  id,
}: {
  label: string;
  hint?: React.ReactNode;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: 'text' | 'email' | 'number';
  autoFocus?: boolean;
  mono?: boolean;
  inputMode?: 'numeric' | 'text' | 'email';
  disabled?: boolean;
  id?: string;
}): React.JSX.Element {
  const generated = useId();
  const fieldId = id ?? generated;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={fieldId} className="text-ink text-xs font-medium">
        {label}
      </Label>
      <Input
        id={fieldId}
        type={type}
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        className={cn('h-8 text-xs', mono ? 'numeric' : '')}
        {...(placeholder !== undefined ? { placeholder } : {})}
        {...(inputMode !== undefined ? { inputMode } : {})}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint !== undefined ? <p className="text-ink-3 text-2xs leading-relaxed">{hint}</p> : null}
    </div>
  );
}

/**
 * A passphrase / token field.
 *
 * Reveal is deliberate: these values are long and hand-typed, and a silently mistyped passphrase
 * is a worse outcome than a briefly visible one on a machine the user is sitting at. The value is
 * never persisted by the renderer — it travels inward on one request and is dropped.
 */
export function SecretField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  autoFocus = false,
  autoComplete = 'off',
  id,
  onSubmit,
}: {
  label: string;
  hint?: React.ReactNode;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  autoComplete?: string;
  id?: string;
  onSubmit?: () => void;
}): React.JSX.Element {
  const generated = useId();
  const fieldId = id ?? generated;
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="space-y-1.5">
      <Label htmlFor={fieldId} className="text-ink text-xs font-medium">
        {label}
      </Label>
      <div className="relative">
        <Input
          id={fieldId}
          type={revealed ? 'text' : 'password'}
          value={value}
          autoFocus={autoFocus}
          autoComplete={autoComplete}
          spellCheck={false}
          className="numeric h-8 pr-8 text-xs"
          {...(placeholder !== undefined ? { placeholder } : {})}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && onSubmit !== undefined) onSubmit();
          }}
        />
        <button
          type="button"
          onClick={() => setRevealed((prev) => !prev)}
          aria-label={revealed ? 'Hide the value' : 'Show the value'}
          aria-pressed={revealed}
          className="text-ink-3 hover:text-ink absolute inset-y-0 right-0 grid w-8 place-items-center rounded-r-md transition-colors"
        >
          {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
      </div>
      {hint !== undefined ? <p className="text-ink-3 text-2xs leading-relaxed">{hint}</p> : null}
    </div>
  );
}
