import { useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useOverlay, type ListCard, type NodeRow, type WindowChoice } from '../index.js';
import { Icon } from './icons.js';

type ButtonProps = ComponentProps<'button'>;
export function Button({ className = '', ...props }: ButtonProps) {
  return <button type="button" className={`btn ${className}`} {...props} />;
}
export function Quiet(props: ButtonProps) {
  return <button type="button" className="sectionlink" {...props} />;
}
export function IconButton({ name, label, className = '', ...props }: ButtonProps & { name: string; label: string }) {
  return (
    <button type="button" title={label} aria-label={label} className={`icon ${className}`} {...props}>
      <Icon name={name} />
    </button>
  );
}
export function Lock({ label = 'Private' }: { label?: string }) {
  return (
    <i className="lock" role="img" aria-label={label} title={label}>
      <Icon name="lock" />
    </i>
  );
}
/** The lock of a private row, saying what it is private through. */
export function RowLock({ row }: { row: Pick<NodeRow, 'privateLabel'> }) {
  return row.privateLabel === null ? null : <Lock label={row.privateLabel} />;
}
/** Display the type in words while forms and routes keep the stored value. */
export function typeLabel(type: string, capitalized = false) {
  const words = type.replaceAll('_', ' ');
  return capitalized ? words.charAt(0).toUpperCase() + words.slice(1) : words;
}
export function listRule({ rule, ruleLabel }: Pick<ListCard, 'rule' | 'ruleLabel'>) {
  return rule?.itemType ? ruleLabel.replace('Type · ' + rule.itemType, 'Type · ' + typeLabel(rule.itemType)) : ruleLabel;
}
export function yearlyLabel(row: NodeRow | null) {
  return row?.itemType === 'person' ? 'Birthday · Yearly' : 'Yearly';
}
export function Yearly({ row }: { row: NodeRow }) {
  return row.dated?.yearly ? <span className="pill yearly">{yearlyLabel(row)}</span> : null;
}
export function RowMarks({ row }: { row: NodeRow }) {
  return (
    <>
      <RowLock row={row} />
      <Yearly row={row} />
    </>
  );
}
export function Switch({ label, checked, ...props }: ButtonProps & { label: string; checked: boolean }) {
  return <button type="button" role="switch" aria-label={label} aria-checked={checked} {...props} />;
}
export function Settings({ label, badges, children }: { label: string; badges: ReactNode; children: ReactNode }) {
  const [open, set] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const ref = useOverlay<HTMLDivElement>(open, { keepFocus: true, onClose: () => set(false), returnFocus: () => button.current });
  return (
    <div ref={ref}>
      <div className="item-heading">
        {badges}
        <Quiet ref={button} data-moreitem="" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => set(!open)}>
          <Icon name="settings" />
          {label}
        </Quiet>
      </div>
      {open && (
        <div id={id} className="item-options">
          {children}
        </div>
      )}
    </div>
  );
}

export function Card({ header, children, className = '', label }: { header?: ReactNode; children: ReactNode; className?: string; label: string }) {
  return (
    <section className={`topic ${className}`} aria-label={label}>
      {header && <header>{header}</header>}
      {children}
    </section>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function DateField(props: ComponentProps<'input'>) {
  return <input type="date" className="control" {...props} />;
}
export function WindowButtons({
  choices,
  onChoose,
  clear,
  children,
  disabled,
}: {
  choices: readonly WindowChoice[];
  onChoose: (choice: WindowChoice) => void;
  clear?: () => void;
  children?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className="btns">
      {choices.map((choice) => (
        <Button data-win="" key={choice.key} disabled={disabled} aria-pressed={choice.current} onClick={() => onChoose(choice)}>
          {choice.label}
          {choice.detail && ' · ' + choice.detail}
        </Button>
      ))}
      {children}
      {clear && (
        <Button data-win="" disabled={disabled} aria-label="Clear window" onClick={clear}>
          Clear
        </Button>
      )}
    </div>
  );
}
