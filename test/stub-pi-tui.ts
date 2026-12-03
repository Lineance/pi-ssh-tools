// Minimal stand-in for @earendil-works/pi-tui (only the Text component is used).
export class Text {
	constructor(
		public text: string,
		public x = 0,
		public y = 0,
	) {}
	setText(text: string) {
		this.text = text;
	}
}
