import { CheckerRejectedError } from "@engageed/plugin-sdk/server";

/**
 * Converts LaTeX, as MathLive writes it, into the Maxima the STACK API reads
 * (ADR-012). It reads a closed set of constructs and rejects everything
 * else with `CheckerRejectedError`, marked as an unsupported form so a
 * preview can say the maths may be good but is written in a way the checker
 * cannot check (ADR-014). An answer it cannot translate is "could not
 * check", never incorrect. Where LaTeX could be read in more than
 * one way it rejects rather than guesses.
 *
 * The Maxima keeps the form that was written, because STACK's form-judging
 * answer tests depend on it: nothing is simplified, reordered or expanded.
 * Implicit multiplication becomes an explicit star, and a run of letters is
 * a product of single-letter variables. Capital letters are variables of
 * their own, so `E` and `I` are never Euler's number or the imaginary unit.
 * The output holds nothing but digits, single letters, Maxima constants, the
 * arithmetic operators and parentheses, so it cannot reach outside the
 * expression it is placed in. Rejection messages never repeat the input.
 */

/** One piece of the LaTeX, after spaces are dropped. */
type Token =
	| { kind: "digit"; text: string; afterSpace: boolean }
	| { kind: "dot"; afterSpace: boolean }
	| { kind: "letter"; text: string }
	| { kind: "symbol"; text: string }
	| { kind: "command"; name: string };

/** The characters that stand for themselves. */
const SYMBOLS = new Set(["+", "-", "(", ")", "^", "{", "}", "[", "]"]);

/** The commands for an operator between two factors, and the Maxima operator each gives. */
const OPERATOR_COMMANDS = new Map([
	["cdot", "*"],
	["times", "*"],
	["div", "/"],
]);

/** The commands for a fraction. */
const FRACTION_COMMANDS = new Set(["frac", "dfrac"]);

/** The commands for a constant, and the Maxima constant each gives. */
const CONSTANT_COMMANDS = new Map([
	["pi", "%pi"],
	["exponentialE", "%e"],
	["imaginaryI", "%i"],
]);

/** The letters that are constants rather than variables, and the Maxima constant each gives. */
const CONSTANT_LETTERS = new Map([
	["e", "%e"],
	["i", "%i"],
]);

/** The commands for a function of one argument, and the Maxima function each gives; both logarithms are natural. */
const FUNCTION_COMMANDS = new Map([
	["sin", "sin"],
	["cos", "cos"],
	["tan", "tan"],
	["ln", "log"],
	["log", "log"],
	["exp", "exp"],
]);

/** The commands that begin an operand. */
const OPERAND_COMMANDS = new Set([
	...FRACTION_COMMANDS,
	...CONSTANT_COMMANDS.keys(),
	...FUNCTION_COMMANDS.keys(),
	"sqrt",
	"mathrm",
	"left",
]);

/** How deeply expressions may nest, far beyond any answer, so deep nesting is rejected rather than overflowing the stack. */
const MAX_NESTING = 64;

/** Every command the converter reads. Any other is rejected as it is read. */
const COMMANDS = new Set([...OPERATOR_COMMANDS.keys(), ...OPERAND_COMMANDS, "right"]);

/** Converts LaTeX to Maxima, or throws `CheckerRejectedError` when it is outside the supported set. */
export function latexToMaxima(latex: string): string {
	return new Parser(tokenize(latex)).parse();
}

function letterToMaxima(letter: string): string {
	return CONSTANT_LETTERS.get(letter) ?? letter;
}

function reject(reason: string): never {
	throw new CheckerRejectedError(`The STACK checker cannot read this maths: ${reason}.`, { unsupportedForm: true });
}

function tokenize(latex: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	// Whether a space came since the last token, so a number never runs across one.
	let afterSpace = false;
	while (index < latex.length) {
		const character = latex.charAt(index);
		if (/\s/.test(character)) {
			index += 1;
			afterSpace = true;
			continue;
		}
		if (/[0-9]/.test(character)) {
			tokens.push({ kind: "digit", text: character, afterSpace });
			index += 1;
		} else if (character === ".") {
			tokens.push({ kind: "dot", afterSpace });
			index += 1;
		} else if (/[a-zA-Z]/.test(character)) {
			tokens.push({ kind: "letter", text: character });
			index += 1;
		} else if (SYMBOLS.has(character)) {
			tokens.push({ kind: "symbol", text: character });
			index += 1;
		} else if (latex.startsWith("\\,", index)) {
			// MathLive's thin space.
			index += 2;
			afterSpace = true;
			continue;
		} else if (character === "\\") {
			const name = /^[a-zA-Z]+/.exec(latex.slice(index + 1))?.[0];
			if (name === undefined || !COMMANDS.has(name)) {
				reject("it uses a command the converter does not support");
			}
			tokens.push({ kind: "command", name });
			index += 1 + name.length;
		} else {
			reject("it uses a character the converter does not support");
		}
		afterSpace = false;
	}
	return tokens;
}

/** A recursive-descent reader over the tokens, giving Maxima as it goes. */
class Parser {
	private position = 0;
	private depth = 0;

	constructor(private readonly tokens: Token[]) {}

	parse(): string {
		const maxima = this.expression();
		if (this.peek() !== undefined) {
			reject("something follows the end of the expression");
		}
		return maxima;
	}

	/** A sum: terms joined by plus and minus, with an optional leading minus. */
	private expression(): string {
		let maxima = "";
		if (this.isSymbol("-")) {
			this.position += 1;
			maxima = "-";
		}
		maxima += this.term();
		while (this.isSymbol("+") || this.isSymbol("-")) {
			const operator = this.isSymbol("+") ? "+" : "-";
			this.position += 1;
			maxima += operator + this.term();
		}
		return maxima;
	}

	/** A product: factors joined by an operator command or written side by side. */
	private term(): string {
		let maxima = this.factor();
		let afterDivision = false;
		for (;;) {
			const operator = this.operatorCommand();
			if (operator !== undefined) {
				this.position += 1;
				maxima += operator + this.factor();
				afterDivision = operator === "/";
			} else if (this.startsFactor()) {
				if (this.startsNumber()) {
					reject("a number is written straight after another factor");
				}
				if (afterDivision) {
					reject("it is unclear how much a division sign divides by");
				}
				maxima += "*" + this.factor();
			} else {
				return maxima;
			}
		}
	}

	/** An operand, raised to a power when an exponent follows. Every nested construct comes through here. */
	private factor(): string {
		if (this.depth >= MAX_NESTING) {
			reject("it is nested too deeply");
		}
		this.depth += 1;
		const maxima = this.power();
		this.depth -= 1;
		return maxima;
	}

	private power(): string {
		const base = this.primary();
		if (!this.isSymbol("^")) {
			return base;
		}
		this.position += 1;
		const exponent = this.argument();
		if (this.isSymbol("^")) {
			reject("a power is raised to another power without braces");
		}
		return `${base}^(${exponent})`;
	}

	/** A number, a variable, a group in brackets or a construct such as a fraction. */
	private primary(): string {
		const token = this.peek();
		if (token?.kind === "digit") {
			return this.number();
		}
		if (token?.kind === "letter") {
			this.position += 1;
			return letterToMaxima(token.text);
		}
		if (this.isSymbol("(") || this.isCommand("left")) {
			return `(${this.parenthesised()})`;
		}
		if (token?.kind !== "command") {
			return reject("an operand is missing or not supported");
		}
		const constant = CONSTANT_COMMANDS.get(token.name);
		if (constant !== undefined) {
			this.position += 1;
			return constant;
		}
		const functionName = FUNCTION_COMMANDS.get(token.name);
		if (functionName !== undefined) {
			this.position += 1;
			return this.application(functionName);
		}
		this.position += 1;
		if (FRACTION_COMMANDS.has(token.name)) {
			const numerator = this.argument();
			const denominator = this.argument();
			// Wrapped whole, so a power or a division that follows takes the fraction, not its denominator.
			return `((${numerator})/(${denominator}))`;
		}
		if (token.name === "sqrt") {
			return this.root();
		}
		if (token.name === "mathrm") {
			return this.uprightLetter();
		}
		return reject("an operand is missing or not supported");
	}

	/**
	 * A function applied to its argument. Without brackets the argument is
	 * one operand, and only another function may follow it straight away:
	 * anything else leaves unclear where the argument ends.
	 */
	private application(functionName: string): string {
		if (this.isSymbol("(") || this.isCommand("left")) {
			return `${functionName}(${this.parenthesised()})`;
		}
		if (this.isSymbol("{")) {
			return `${functionName}(${this.argument()})`;
		}
		const argument = this.factor();
		const next = this.peek();
		const functionFollows = next?.kind === "command" && FUNCTION_COMMANDS.has(next.name);
		if (this.operatorCommand() !== undefined || (this.startsFactor() && !functionFollows)) {
			reject("it is unclear where a function's argument ends");
		}
		return `${functionName}(${argument})`;
	}

	/** A square root, or with an index in square brackets, a root of that degree. */
	private root(): string {
		if (!this.isSymbol("[")) {
			return `sqrt(${this.argument()})`;
		}
		this.position += 1;
		const index = this.expression();
		this.expectSymbol("]");
		const radicand = this.argument();
		// Wrapped whole, so a power that follows raises the root, not its exponent.
		return `((${radicand})^(1/(${index})))`;
	}

	/** One upright letter in braces, as MathLive writes Euler's number. */
	private uprightLetter(): string {
		this.expectSymbol("{");
		const token = this.peek();
		if (token?.kind !== "letter") {
			return reject("upright text is not a single letter");
		}
		this.position += 1;
		this.expectSymbol("}");
		return letterToMaxima(token.text);
	}

	/**
	 * A command's argument or an exponent, as LaTeX reads one: an expression
	 * in braces, or else the single character that follows.
	 */
	private argument(): string {
		if (this.isSymbol("{")) {
			this.position += 1;
			const inner = this.expression();
			this.expectSymbol("}");
			return inner;
		}
		const token = this.peek();
		if (token?.kind === "digit") {
			this.position += 1;
			return token.text;
		}
		if (token?.kind === "letter") {
			this.position += 1;
			return letterToMaxima(token.text);
		}
		const constant = token?.kind === "command" ? CONSTANT_COMMANDS.get(token.name) : undefined;
		if (constant !== undefined) {
			this.position += 1;
			return constant;
		}
		return reject("an argument or exponent is missing or not supported");
	}

	/** The expression inside a pair of parentheses or a pair of fences, which must match. */
	private parenthesised(): string {
		const fenced = this.isCommand("left");
		if (fenced) {
			this.position += 1;
		}
		this.expectSymbol("(");
		const inner = this.expression();
		if (fenced) {
			this.expectCommand("right");
		}
		this.expectSymbol(")");
		return inner;
	}

	/** Digits, with at most one decimal point between digits. */
	private number(): string {
		let maxima = this.digits();
		const point = this.peek();
		if (point?.kind === "dot" && !point.afterSpace) {
			this.position += 1;
			const after = this.peek();
			if (after?.kind !== "digit" || after.afterSpace) {
				reject("a decimal point has no digit after it");
			}
			maxima += "." + this.digits();
		}
		return maxima;
	}

	/** A run of digits with no space inside it. */
	private digits(): string {
		let maxima = "";
		for (let token = this.peek(); token?.kind === "digit"; token = this.peek()) {
			if (maxima !== "" && token.afterSpace) {
				break;
			}
			maxima += token.text;
			this.position += 1;
		}
		return maxima;
	}

	/** The Maxima operator for an operator command at the current token, if there is one. */
	private operatorCommand(): string | undefined {
		const token = this.peek();
		if (token?.kind !== "command") {
			return undefined;
		}
		return OPERATOR_COMMANDS.get(token.name);
	}

	private startsFactor(): boolean {
		const token = this.peek();
		return (
			token?.kind === "digit" ||
			token?.kind === "dot" ||
			token?.kind === "letter" ||
			this.isSymbol("(") ||
			(token?.kind === "command" && OPERAND_COMMANDS.has(token.name))
		);
	}

	private startsNumber(): boolean {
		const token = this.peek();
		return token?.kind === "digit" || token?.kind === "dot";
	}

	private isSymbol(text: string): boolean {
		const token = this.peek();
		return token?.kind === "symbol" && token.text === text;
	}

	private isCommand(name: string): boolean {
		const token = this.peek();
		return token?.kind === "command" && token.name === name;
	}

	private expectSymbol(text: string): void {
		if (!this.isSymbol(text)) {
			reject("a bracket or a part of a construct is missing");
		}
		this.position += 1;
	}

	private expectCommand(name: string): void {
		if (!this.isCommand(name)) {
			reject("a bracket or a part of a construct is missing");
		}
		this.position += 1;
	}

	private peek(): Token | undefined {
		return this.tokens[this.position];
	}
}
