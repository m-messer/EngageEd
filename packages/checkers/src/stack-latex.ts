import { CheckerRejectedError } from "./errors.js";

/**
 * Converts LaTeX, as MathLive writes it, into the Maxima the STACK API reads
 * (ADR-012). It reads a closed set of constructs and rejects everything
 * else with `CheckerRejectedError`, so an answer it cannot translate is
 * "could not check", never incorrect. Where LaTeX could be read in more than
 * one way it rejects rather than guesses.
 *
 * The Maxima keeps the form that was written, because STACK's form-judging
 * answer tests depend on it: nothing is simplified, reordered or expanded.
 * Implicit multiplication becomes an explicit star, and a run of letters is
 * a product of single-letter variables. The output holds nothing but
 * digits, lowercase letters, Euler's and other Maxima constants, the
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
const SYMBOLS = new Set(["+", "-", "(", ")", "^", "{", "}"]);

/** The commands for an operator between two factors, and the Maxima operator each gives. */
const OPERATOR_COMMANDS = new Map([
	["cdot", "*"],
	["times", "*"],
	["div", "/"],
]);

/** The commands for a fraction. */
const FRACTION_COMMANDS = new Set(["frac", "dfrac"]);

/** Every command the converter reads. Any other is rejected as it is read. */
const COMMANDS = new Set([...OPERATOR_COMMANDS.keys(), ...FRACTION_COMMANDS, "left", "right"]);

/** Converts LaTeX to Maxima, or throws `CheckerRejectedError` when it is outside the supported set. */
export function latexToMaxima(latex: string): string {
	return new Parser(tokenize(latex)).parse();
}

function reject(reason: string): never {
	throw new CheckerRejectedError(`The STACK checker cannot read this maths: ${reason}.`);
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
		} else if (/[a-z]/.test(character)) {
			tokens.push({ kind: "letter", text: character });
			index += 1;
		} else if (SYMBOLS.has(character)) {
			tokens.push({ kind: "symbol", text: character });
			index += 1;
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

	/** An operand, raised to a power when an exponent follows. */
	private factor(): string {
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
			return token.text;
		}
		if (this.isSymbol("(") || this.isCommand("left")) {
			return `(${this.parenthesised()})`;
		}
		if (token?.kind === "command" && FRACTION_COMMANDS.has(token.name)) {
			this.position += 1;
			const numerator = this.argument();
			const denominator = this.argument();
			return `(${numerator})/(${denominator})`;
		}
		return reject("an operand is missing or not supported");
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
		if (token?.kind === "digit" || token?.kind === "letter") {
			this.position += 1;
			return token.text;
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
			this.isCommand("left") ||
			(token?.kind === "command" && FRACTION_COMMANDS.has(token.name))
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
