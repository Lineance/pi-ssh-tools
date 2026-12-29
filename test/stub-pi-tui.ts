// Minimal stand-in for @earendil-works/pi-tui. The extension imports Text at
// render time and the password dialog components (Box/Container/Input/Spacer)
// at dialog time; outside pi these stubs keep the named imports linkable.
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

export class Spacer {
	constructor(public size = 0) {}
	render() {
		return [];
	}
}

export class Box {
	children: unknown[] = [];
	constructor(
		public paddingX = 0,
		public paddingY = 0,
		public bgFn?: (text: string) => string,
	) {}
	addChild(component: unknown) {
		this.children.push(component);
	}
	render() {
		return [];
	}
}

export class Container {
	children: unknown[] = [];
	addChild(component: unknown) {
		this.children.push(component);
	}
	render() {
		return [];
	}
}

export class Input {
	focused = false;
	constructor(public options?: { placeholder?: string }) {}
	getValue() {
		return "";
	}
	handleInput(_data: string) {}
	render() {
		return [];
	}
}
