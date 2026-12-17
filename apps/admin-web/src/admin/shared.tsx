import { useEffect, useState } from "react";
import { ErrorNotice } from "../ui";

/** Loads once per cache key (`deps`), and again when `reload` is called. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState("");
	const [version, setVersion] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: deps are the caller's cache key
	useEffect(() => {
		let live = true;
		setError("");
		load()
			.then((value) => live && setData(value))
			.catch((reason) => live && setError(String(reason.message ?? reason)));
		return () => {
			live = false;
		};
	}, [...deps, version]);
	return { data, error, reload: () => setVersion((value) => value + 1) };
}

export function Failure({
	message,
	onRetry,
}: {
	message: string;
	onRetry?: () => void;
}) {
	return message ? <ErrorNotice message={message} onRetry={onRetry} /> : null;
}

/** One group of two buttons where exactly one is on. */
export function Segmented<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: { id: T; label: string; off?: boolean }[];
	onChange: (value: T) => void;
}) {
	return (
		<fieldset className="seg">
			<legend className="sr-only">{label}</legend>
			{options.map((option) => (
				<button
					key={option.id}
					type="button"
					className={option.off ? "off" : undefined}
					aria-pressed={option.id === value}
					onClick={() => onChange(option.id)}
				>
					{option.label}
				</button>
			))}
		</fieldset>
	);
}
