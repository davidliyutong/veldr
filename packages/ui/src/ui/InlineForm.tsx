import { isTag } from '../window';
// A form in place (docs/features/52-ui-components.md): up to three fields for
// something that destroys nothing (add a port forward, name a thing), opened
// under the button that asks for it (InlineFormPopover: a popover, its first
// field focused) or as a new row of a list (InlineForm, layout 'row', in the
// list's header slot). A dialog is for confirmations and for forms with more
// fields or about security.
//
// - Enter in a field submits; Escape closes it (an open popover's through
//   the overlay stack, a row's itself); Cancel does too.
// - Each field is checked as it is typed (required, then its own
//   validator): what is wrong shows under the field once it was changed
//   (or a submit was tried), linked to it (aria-describedby) and marked
//   (aria-invalid). Submit stays aria-disabled, its hint saying why, while
//   anything is wrong; a field left empty is not called wrong before it is
//   touched, the button just says what to fill in.
// - A failure the hub returns as a code comes back to the field it is about
//   (validation.ts fieldErrors, which the feature registered), with its fix
//   when it has one ("Use 3001"), which fills the fields in; a code no field
//   takes shows under the form. The message stays until the field changes.
// - A field may draw a control of its own in place of the plain input (a
//   Combobox offering suggestions: a folder's subfolders, ssh hosts): it is
//   given the input's props, and Enter that took a suggestion (the event's
//   default prevented) does not submit.
// - In a narrow row (a sidebar's tree) Submit and Cancel are icon buttons
//   (actions 'icons'); more of the form (options folded under the fields)
//   is its children.
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { Check, X } from 'lucide-react';
import { t } from '../i18n/kit';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { IconButton, IconButtonSize } from './IconButton';
import { insideOverlay } from './overlay';
import { Popover, type PopoverAnchor, type PopoverPlacement } from './Popover';
import { Tooltip } from './Tooltip';
import { failureCode, fieldErrors, type FieldError, type Validator } from './validation';

/** What a field's own control (InlineFormField.render) is given: the props
 * of the input it stands for. */
export interface InlineFieldControl {
  id: string;
  name: string;
  value: string;
  onChange(value: string): void;
  inputRef: RefObject<HTMLInputElement | null>;
  className: string;
  placeholder?: string;
  readOnly: boolean;
  'aria-label'?: string;
  'aria-required'?: boolean;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}

export interface InlineFormField {
  /** Its key in the values. */
  name: string;
  /** Its label: above it in a popover, its placeholder and name in a row. */
  label: string;
  placeholder?: string;
  /** Its value when the form opens. */
  value?: string;
  /** Something must be typed in it. */
  required?: boolean;
  /** Its own check after required (validation.ts validators, or a function). */
  validate?: Validator;
  /** A number (the keyboard's digits) or a secret; text by default. */
  type?: 'text' | 'number' | 'password';
  /** Takes the room left in a row (the name beside a port). */
  grow?: boolean;
  /** Its own control in place of the plain input (a Combobox), drawn with
   * the input's props. */
  render?(control: InlineFieldControl): ReactNode;
  /** A line under it while nothing is wrong with it (where a typed folder
   * leads). */
  description?: ReactNode;
}

export interface InlineFormProps {
  /** Up to three. */
  fields: readonly InlineFormField[];
  /** What submitting does ("Add", "Rename"). */
  submitLabel: string;
  /** Called with the values once they are valid. A rejection with a code
   * comes back to the fields (validation.ts); any other, or one no field
   * takes, shows under the form. Whoever opened the form closes it. */
  onSubmit(values: Record<string, string>): void | Promise<void>;
  onCancel(): void;
  /** Where the hub's codes are looked up first (registerFieldErrors' scope). */
  errorScope?: string;
  /** A failure's text when no field takes it (the page's errorText); its
   * message by default. */
  errorText?(e: unknown): string;
  /** Its accessible name. */
  label?: string;
  /** 'row': fields side by side, a list's new row; 'stack': labels above
   * the fields (in a popover). */
  layout?: 'row' | 'stack';
  /** Why it cannot be submitted whatever is typed. */
  disabledReason?: DisabledReason;
  className?: string;
  /** Submit and Cancel as text buttons (default), or as icon buttons for a
   * row too narrow for their words (a sidebar's). */
  actions?: 'text' | 'icons';
  /** The first field takes the keyboard when the form appears. */
  autoFocus?: boolean;
  /** Told the values as they are typed (to check them elsewhere). */
  onChange?(values: Readonly<Record<string, string>>): void;
  /** More of the form, under its fields (options folded away). */
  children?: ReactNode;
}

type Values = Record<string, string>;

const initial = (fields: readonly InlineFormField[]): Values => Object.fromEntries(fields.map((f) => [f.name, f.value ?? '']));

/** A form of up to three fields, in place (see the header). */
export function InlineForm({
  fields,
  submitLabel,
  onSubmit,
  onCancel,
  errorScope,
  errorText,
  label,
  layout = 'row',
  disabledReason,
  className,
  actions = 'text',
  autoFocus,
  onChange,
  children,
}: InlineFormProps): ReactElement {
  const id = useId();
  const [values, setValues] = useState<Values>(() => initial(fields));
  const [touched, setTouched] = useState<ReadonlySet<string>>(() => new Set());
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The hub's answer: by field, and the form's own. */
  const [served, setServed] = useState<{ fields: Record<string, FieldError>; form?: string }>({ fields: {} });
  // One ref per field, kept, so a field's own control is given the same one
  // each render.
  const inputs = useRef(new Map<string, RefObject<HTMLInputElement | null>>());
  const refFor = (name: string) => {
    let ref = inputs.current.get(name);
    if (!ref) inputs.current.set(name, (ref = { current: null }));
    return ref;
  };

  const empty = (f: InlineFormField) => !!f.required && !values[f.name]?.trim();
  /** What is wrong with a field now: the hub's answer, then the checks. */
  const problem = (f: InlineFormField): FieldError | undefined => {
    const hub = served.fields[f.name];
    if (hub) return hub;
    if (empty(f)) return touched.has(f.name) || tried ? { field: f.name, message: t('ui.valid.required') } : undefined;
    const message = f.validate?.(values[f.name] ?? '', values);
    return message ? { field: f.name, message } : undefined;
  };
  const problems = new Map(fields.flatMap((f) => (problem(f) ? [[f.name, problem(f)!] as const] : [])));

  /** Why submit cannot act now, if it cannot. */
  const reason = (): DisabledReason | undefined => {
    if (busy) return 'running';
    if (disabledReason) return disabledReason;
    for (const f of fields) {
      const p = problems.get(f.name);
      if (p) return { text: t('ui.form.fix', { field: f.label, message: p.message }) };
      if (empty(f)) return { text: t('ui.form.fill', { field: f.label }) };
    }
    return undefined;
  };
  const blocked = reason();

  const change = (name: string, value: string) => {
    const next = { ...values, [name]: value };
    setValues(next);
    onChange?.(next);
    setTouched((s) => (s.has(name) ? s : new Set(s).add(name)));
    setServed((s) => {
      if (!s.fields[name] && !s.form) return s;
      const { [name]: _gone, ...rest } = s.fields;
      return { fields: rest };
    });
  };

  const focusField = (name: string) => {
    const el = inputs.current.get(name)?.current;
    el?.focus({ preventScroll: true });
    el?.select();
  };

  const submit = async () => {
    setTried(true);
    if (blocked) {
      // The first field that is wrong or empty takes the keyboard.
      const first = fields.find((f) => problems.has(f.name) || empty(f));
      if (first) focusField(first.name);
      return;
    }
    const sent = { ...values };
    setBusy(true);
    try {
      await onSubmit(sent);
    } catch (e) {
      const failure = failureCode(e);
      const mapped = failure ? fieldErrors(failure.code, failure.params, sent, errorScope) : [];
      const byField: Record<string, FieldError> = {};
      let form: string | undefined;
      for (const err of mapped) {
        if (err.field && fields.some((f) => f.name === err.field)) byField[err.field] ??= err;
        else form ??= err.message;
      }
      if (!mapped.length) form = errorText ? errorText(e) : e instanceof Error ? e.message : String(e);
      setServed({ fields: byField, form });
      const first = fields.find((f) => byField[f.name]);
      if (first) requestAnimationFrame(() => focusField(first.name));
    } finally {
      setBusy(false);
    }
  };

  const applyFix = (err: FieldError) => {
    if (!err.fix) return;
    const fix = err.fix.values;
    const next = { ...values, ...fix };
    setValues(next);
    onChange?.(next);
    setServed((s) => {
      const rest = { ...s.fields };
      for (const name of Object.keys(fix)) delete rest[name];
      if (err.field) delete rest[err.field];
      return { fields: rest, form: s.form };
    });
    if (err.field) requestAnimationFrame(() => focusField(err.field!));
  };

  useEffect(() => {
    if (autoFocus && fields[0]) inputs.current.get(fields[0].name)?.current?.focus({ preventScroll: true });
    // On its appearing only.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // Enter that took a field's suggestion is the field's.
    if (e.key === 'Enter' && isTag(e.target, 'input') && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      void submit();
    } else if (e.key === 'Escape' && !e.defaultPrevented && !insideOverlay(e.target)) {
      // A row closes itself; a popover's Escape is the stack's.
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return (
    <form
      className={`ui-inline-form ${className ?? ''}`.trim()}
      data-layout={layout}
      aria-label={label}
      aria-busy={busy || undefined}
      noValidate
      onKeyDown={onKeyDown}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="ui-inline-form-fields">
        {fields.map((f) => {
          const p = problems.get(f.name);
          const fieldId = `${id}-${f.name}`;
          const messageId = `${fieldId}-message`;
          return (
            <div key={f.name} className="ui-field" data-grow={f.grow || undefined} data-invalid={p ? '' : undefined}>
              {layout === 'stack' && (
                <label className="ui-field-label" htmlFor={fieldId}>
                  {f.label}
                </label>
              )}
              {f.render ? (
                f.render({
                  id: fieldId,
                  name: f.name,
                  value: values[f.name] ?? '',
                  onChange: (v) => change(f.name, v),
                  inputRef: refFor(f.name),
                  className: 'input ui-field-input',
                  placeholder: f.placeholder ?? (layout === 'row' ? f.label : undefined),
                  readOnly: busy,
                  'aria-label': layout === 'row' ? f.label : undefined,
                  'aria-required': f.required || undefined,
                  'aria-invalid': p ? true : undefined,
                  'aria-describedby': p ? messageId : undefined,
                })
              ) : (
                <input
                  ref={refFor(f.name)}
                  id={fieldId}
                  name={f.name}
                  className="input ui-field-input"
                  type={f.type === 'password' ? 'password' : 'text'}
                  inputMode={f.type === 'number' ? 'numeric' : undefined}
                  value={values[f.name] ?? ''}
                  placeholder={f.placeholder ?? (layout === 'row' ? f.label : undefined)}
                  aria-label={layout === 'row' ? f.label : undefined}
                  aria-required={f.required || undefined}
                  aria-invalid={p ? true : undefined}
                  aria-describedby={p ? messageId : undefined}
                  readOnly={busy}
                  spellCheck={false}
                  autoComplete={f.type === 'password' ? 'new-password' : 'off'}
                  onChange={(e) => change(f.name, e.target.value)}
                />
              )}
              {!p && f.description !== undefined && f.description !== null && f.description !== false && (
                <div className="ui-field-description">{f.description}</div>
              )}
              {p && (
                <div id={messageId} className="ui-field-message">
                  <span>{p.message}</span>
                  {p.fix && (
                    <>
                      {' · '}
                      <button type="button" className="link" data-fix={f.name} onClick={() => applyFix(p)}>
                        {p.fix.label}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {actions === 'icons' ? (
          <IconButtonSize.Provider value="sm">
            <div className="ui-inline-form-actions">
              <IconButton
                icon={Check}
                label={submitLabel}
                busy={busy}
                disabledReason={blocked}
                data-submit=""
                onPress={() => void submit()}
              />
              <IconButton icon={X} label={t('ui.form.cancel')} data-cancel="" onPress={onCancel} />
            </div>
          </IconButtonSize.Provider>
        ) : (
          <div className="ui-inline-form-actions">
            <Tooltip disabledReason={blocked}>
              <button type="submit" className="primary sm" aria-busy={busy || undefined} {...disabledTriggerProps(blocked)}>
                {submitLabel}
              </button>
            </Tooltip>
            <button type="button" className="ghost sm" onClick={onCancel}>
              {t('ui.form.cancel')}
            </button>
          </div>
        )}
      </div>
      {children}
      {served.form && (
        <div className="ui-field-message" role="alert">
          {served.form}
        </div>
      )}
    </form>
  );
}

export interface InlineFormPopoverProps extends Omit<InlineFormProps, 'layout'> {
  open: boolean;
  /** The button it opens under, or a point. */
  anchor: PopoverAnchor;
  placement?: PopoverPlacement;
}

/** An inline form in a popover under its button (see the header): a
 * dialog with its first field focused; Escape and a press outside cancel
 * it, and it follows its button when what the button is in scrolls. */
export function InlineFormPopover({ open, anchor, placement, onCancel, label, ...form }: InlineFormPopoverProps): ReactElement {
  return (
    <Popover
      open={open}
      anchor={anchor}
      placement={placement}
      role="dialog"
      label={label}
      focus="first"
      keepOnScroll
      className="ui-inline-form-popover"
      onClose={() => onCancel()}
    >
      <InlineForm {...form} label={label} layout="stack" onCancel={onCancel} />
    </Popover>
  );
}
