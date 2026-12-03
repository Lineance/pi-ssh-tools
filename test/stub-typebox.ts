// Minimal typebox stand-in: index.ts only builds a flat object schema for
// ssh_switch; pi provides the real typebox at runtime.
export type Schema = Record<string, unknown>;

const primitive = (type: string) => (options: Schema = {}): Schema => ({ type, ...options });

export const Type = {
	String: primitive("string"),
	Number: primitive("number"),
	Boolean: primitive("boolean"),
	Object: (properties: Record<string, Schema> = {}, options: Schema = {}): Schema => ({
		type: "object",
		properties,
		...options,
	}),
	Optional: (schema: Schema): Schema => schema,
};
