import type { ReactNode } from "react";

/** Placeholders shown while a page waits for data, shaped like what replaces them. */

// Fixed slots, so the placeholders need no index keys.
const SLOTS = ["a", "b", "c", "d", "e", "f", "g", "h"];

/** Tells screen readers something is loading; the shapes themselves are hidden. */
function Busy({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div role="status" aria-busy="true" aria-live="polite">
			<span className="sr-only">{label}</span>
			<div aria-hidden="true">{children}</div>
		</div>
	);
}

/** A row of headline-number cards: the spend card, then `count - 1` more. */
export function SkeletonFigures({ count = 5 }: { count?: number }) {
	return (
		<Busy label="Loading totals">
			<div className="figures">
				{SLOTS.slice(0, count).map((slot, index) => (
					<div className={index === 0 ? "figure lead" : "figure"} key={slot}>
						<i className="skeleton skeleton-label" />
						<i
							className={
								index === 0
									? "skeleton skeleton-figure lead"
									: "skeleton skeleton-figure"
							}
						/>
					</div>
				))}
			</div>
		</Busy>
	);
}

/** List or table rows: a name, a bar, a number. */
export function SkeletonRows({
	rows = 4,
	label = "Loading",
}: {
	rows?: number;
	label?: string;
}) {
	return (
		<Busy label={label}>
			<div className="rows">
				{SLOTS.slice(0, rows).map((slot) => (
					<div className="row skeleton-row" key={slot}>
						<i className="skeleton skeleton-line" />
						<i className="skeleton skeleton-bar" />
						<i className="skeleton skeleton-amount" />
					</div>
				))}
			</div>
		</Busy>
	);
}

/** A failed load: what happened, in words, and a way to try again. */
export function ErrorNotice({
	message,
	onRetry,
	title = "Something went wrong",
}: {
	message: string;
	onRetry?: () => void;
	title?: string;
}) {
	return (
		<div className="notice" role="alert">
			<strong>{title}</strong>
			<p>{message}</p>
			{onRetry ? (
				<div>
					<button type="button" onClick={onRetry}>
						Try again
					</button>
				</div>
			) : null}
		</div>
	);
}

/** Nothing to show yet: say so, and say what to do about it. */
export function EmptyState({
	title,
	children,
}: {
	title: string;
	children?: ReactNode;
}) {
	return (
		<div className="empty-state">
			<strong>{title}</strong>
			{children ? <p>{children}</p> : null}
		</div>
	);
}
