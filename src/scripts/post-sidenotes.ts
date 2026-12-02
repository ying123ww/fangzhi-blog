export function placeFootnotes(content: HTMLElement, rail: HTMLElement, wide: MediaQueryList) {
	const footnotes = content.querySelector<HTMLElement>("section[data-footnotes]");
	const list = footnotes?.querySelector<HTMLOListElement>(":scope > ol");
	if (!footnotes || !list) return;

	const references = new Map<string, HTMLAnchorElement>();
	for (const link of content.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]")) {
		if (!references.has(link.hash)) references.set(link.hash, link);
	}
	const entries = [...list.querySelectorAll<HTMLLIElement>(":scope > li")].map((note) => ({
		note,
		reference: references.get(new URL(`#${note.id}`, document.baseURI).hash),
	}));
	const placeholder = document.createComment("Footnotes return here on narrow screens");
	footnotes.before(placeholder);
	let frame = 0;

	const alignNotes = () => {
		const listTop = list.getBoundingClientRect().top;
		let nextTop = 0;
		const offsets = entries.map(({ note, reference }) => {
			const referenceTop = reference ? reference.getBoundingClientRect().top - listTop : 0;
			const offset = Math.max(0, referenceTop - nextTop);
			nextTop += offset + note.getBoundingClientRect().height + 12;
			return offset;
		});
		for (const [index, { note }] of entries.entries()) {
			// The flex list adds 12px between items. Offsets only fill the remaining space.
			note.style.setProperty("--post-note-offset", `${offsets[index]}px`);
		}
	};

	const observer = new ResizeObserver(() => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(alignNotes);
	});

	const updatePlacement = () => {
		observer.disconnect();
		cancelAnimationFrame(frame);
		rail.hidden = !wide.matches;
		if (wide.matches) {
			rail.append(footnotes);
			alignNotes();
			observer.observe(content);
			for (const { note } of entries) observer.observe(note);
		} else {
			placeholder.after(footnotes);
		}
	};

	updatePlacement();
	wide.addEventListener("change", updatePlacement);
}
