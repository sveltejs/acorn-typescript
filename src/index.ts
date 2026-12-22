import * as acornNamespace from 'acorn';
import { generateAcornTypeScript } from './tokenType.js';
import {
	Accessibility,
	LookaheadState,
	ModifierBase,
	ParsingContext,
	TryParse,
	TsModifier
} from './types.js';
import { TS_SCOPE_OTHER, TS_SCOPE_TS_MODULE } from './scopeflags.js';
import { skipWhiteSpaceToLineBreak } from './whitespace.js';
import { checkKeyName, DestructuringErrors, resolvePrivateNameConflict } from './parseutil.js';
import { DecoratorsError, TypeScriptError } from './error.js';
import { AcornParseClass } from './middleware.js';
import type { Node, TokenType, Position, Options, Expression } from 'acorn';
import generateParseDecorators from './extentions/decorators.js';
import generateJsxParser from './extentions/jsx/index.js';
import generateParseImportAssertions from './extentions/import-assertions.js';
import type { BufferedParserEvents } from './effects.js';
import { adaptParser } from './effects-adapter.js';

declare module 'acorn' {
	export const isIdentifierChar: any;
	export const isIdentifierStart: any;
	export const isNewLine: any;
	export const lineBreak: any;
	export const lineBreakG: any;
	export const nonASCIIwhitespace: any;
	export const tokContexts: any;
}

const skipWhiteSpace = /(?:\s|\/\/.*|\/\*[^]*?\*\/)*/g;

function assert(x: boolean): void {
	if (!x) {
		throw new Error('Assert fail');
	}
}

function tsIsClassAccessor(modifier: string): any {
	return modifier === 'accessor';
}

function tsIsVarianceAnnotations(modifier: string): any {
	return modifier === 'in' || modifier === 'out';
}

const FUNC_STATEMENT = 1,
	FUNC_HANGING_STATEMENT = 2,
	FUNC_NULLABLE_ID = 4;

const acornScope = {
	SCOPE_TOP: 1,
	SCOPE_FUNCTION: 2,
	SCOPE_ASYNC: 4,
	SCOPE_GENERATOR: 8,
	SCOPE_ARROW: 16,
	SCOPE_SIMPLE_CATCH: 32,
	SCOPE_SUPER: 64,
	SCOPE_DIRECT_SUPER: 128,
	SCOPE_CLASS_STATIC_BLOCK: 256,
	SCOPE_VAR: 256,
	BIND_NONE: 0, // Not a binding
	BIND_VAR: 1, // Var-style binding
	BIND_LEXICAL: 2, // Let- or const-style binding
	BIND_FUNCTION: 3, // Function declaration
	BIND_SIMPLE_CATCH: 4, // Simple (identifier pattern) catch binding
	BIND_OUTSIDE: 5, // Special case for function names as bound inside the
	BIND_TS_TYPE: 6,
	BIND_TS_INTERFACE: 7,
	BIND_TS_NAMESPACE: 8 | 0b00010000_0000_00, // includes BIND_FLAGS_TS_EXPORT_ONLY for declaration merging
	BIND_FLAGS_TS_EXPORT_ONLY: 0b00010000_0000_00,
	BIND_FLAGS_TS_IMPORT: 0b01000000_0000_00,
	BIND_FLAGS_TS_ENUM: 0b00000100_0000_00,
	BIND_FLAGS_TS_CONST_ENUM: 0b00001000_0000_00,
	BIND_TS_ENUM: 2 | 0b00000100_0000_00,
	BIND_TS_CONST_ENUM: 2 | 0b00000100_0000_00 | 0b00001000_0000_00,
	BIND_FLAGS_CLASS: 0b00000010_0000_00
	// function
};

function functionFlags(async, generator) {
	return (
		acornScope.SCOPE_FUNCTION |
		(async ? acornScope.SCOPE_ASYNC : 0) |
		(generator ? acornScope.SCOPE_GENERATOR : 0)
	);
}

function isPossiblyLiteralEnum(expression: any): boolean {
	if (expression.type !== 'MemberExpression') return false;

	const { computed, property } = expression;

	// A computed access can still be a literal enum reference when the key is a
	// string, as in `Bar['b']` or `Bar[`c`]`.
	if (
		computed &&
		!(property.type === 'Literal' && typeof property.value === 'string') &&
		(property.type !== 'TemplateLiteral' || property.expressions.length > 0)
	) {
		return false;
	}

	return isUncomputedMemberExpressionChain(expression.object);
}

function isAmbientNumericUnaryExpression(expression: Expression): boolean {
	return (
		expression.type === 'UnaryExpression' &&
		(expression.operator === '-' || expression.operator === '+') &&
		expression.argument.type === 'Literal' &&
		(typeof expression.argument.value === 'number' || typeof expression.argument.value === 'bigint')
	);
}

function isUncomputedMemberExpressionChain(expression: any): boolean {
	if (expression.type === 'Identifier') return true;
	if (expression.type !== 'MemberExpression') return false;
	if (expression.computed) return false;

	return isUncomputedMemberExpressionChain(expression.object);
}

function tsIsAccessModifier(modifier: string): modifier is Accessibility {
	return modifier === 'private' || modifier === 'public' || modifier === 'protected';
}

function tokenCanStartExpression(token: TokenType): boolean {
	return Boolean((token as any).startsExpr);
}

function nonNull<T>(x?: T | null): T {
	if (x == null) {
		throw new Error(`Unexpected ${x} value.`);
	}
	return x;
}

type FailedParseBranch = {
	events: BufferedParserEvents;
	selected: boolean;
};

// Doesn't handle "void" or "null" because those are keywords, not identifiers.
// It also doesn't handle "intrinsic", since usually it's not a keyword.
function keywordTypeFromName(value: string): Node | typeof undefined {
	switch (value) {
		case 'any':
			return 'TSAnyKeyword';
		case 'boolean':
			return 'TSBooleanKeyword';
		case 'bigint':
			return 'TSBigIntKeyword';
		case 'never':
			return 'TSNeverKeyword';
		case 'number':
			return 'TSNumberKeyword';
		case 'object':
			return 'TSObjectKeyword';
		case 'string':
			return 'TSStringKeyword';
		case 'symbol':
			return 'TSSymbolKeyword';
		case 'undefined':
			return 'TSUndefinedKeyword';
		case 'unknown':
			return 'TSUnknownKeyword';
		default:
			return undefined;
	}
}

export function tsPlugin(options?: {
	// default false
	dts?: boolean;
	// default false
	// disallowAmbiguousJSXLike?: boolean
	// default true
	jsx?:
		| boolean
		| {
				allowNamespaces?: boolean;
				allowNamespacedObjects?: boolean;
		  };
}) {
	const { dts = false } = options || {};
	const disallowAmbiguousJSXLike = !!options?.jsx;

	return function (Parser: typeof AcornParseClass) {
		const _acorn = Parser.acorn || acornNamespace;
		const acornTypeScript = generateAcornTypeScript(_acorn);
		const tt = _acorn.tokTypes;
		// @ts-ignore
		const keywordTypes = _acorn.keywordTypes;
		const isIdentifierStart = _acorn.isIdentifierStart;
		const lineBreak = _acorn.lineBreak;
		const isNewLine = _acorn.isNewLine;
		const tokContexts = _acorn.tokContexts;
		const isIdentifierChar = _acorn.isIdentifierChar;

		const {
			tokTypes,
			tokContexts: tsTokContexts,
			keywordsRegExp,
			tokenIsLiteralPropertyName,
			tokenIsTemplate,
			tokenIsTSDeclarationStart,
			tokenIsIdentifier,
			tokenIsKeywordOrIdentifier,
			tokenIsTSTypeOperator
		} = acornTypeScript;

		function nextLineBreak(code, from, end = code.length) {
			for (let i = from; i < end; i++) {
				let next = code.charCodeAt(i);
				if (isNewLine(next))
					return i < end - 1 && next === 13 && code.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
			}
			return -1;
		}

		// extend decorators
		Parser = generateParseDecorators(Parser, acornTypeScript, _acorn);

		// extend jsx
		if (options?.jsx) {
			Parser = generateJsxParser(
				_acorn,
				acornTypeScript,
				Parser,
				typeof options.jsx === 'boolean' ? {} : options.jsx
			);
		}

		// extend import asset
		Parser = generateParseImportAssertions(Parser, acornTypeScript, _acorn);

		const EffectParser = adaptParser(Parser, {
			acornTokenTypes: tt,
			typeScriptTokenTypes: tokTypes,
			scope: acornScope
		});

		class TypeScriptParser extends EffectParser {
			preValue: any = null;
			preToken: any = null;
			isLookahead: boolean = false;
			isAmbientContext: boolean = false;
			inAbstractClass: boolean = false;
			inType: boolean = false;
			inDisallowConditionalTypesContext: boolean = false;
			maybeInArrowParameters: boolean = false;
			shouldParseArrowReturnType: any | undefined = undefined;
			shouldParseAsyncArrowReturnType: any | undefined = undefined;
			// Arrow start that may not have a return type (conditional consequent).
			noArrowReturnTypeAt: number = -1;
			// Consequent starts already known not to be return-typed arrows.
			conditionalConsequentNotArrowAt: Set<number> = new Set();
			decoratorStack: any[] = [[]];
			importsStack: any[] = [[]];
			/**
			 * we will only parse one import node or export node at same time.
			 * default kind is undefined
			 * */
			importOrExportOuterKind: string | undefined = undefined;
			ecmaVersion: number;

			constructor(options: Options, input: string, startPos?: number) {
				super(options, input, startPos);
				// Acorn normalizes this to numbers 3-16 etc, but it's not reflected in the types
				this.ecmaVersion = this.options.ecmaVersion as number;
			}

			// support in Class static
			static get acornTypeScript() {
				return acornTypeScript;
			}

			// support in runtime, get acornTypeScript be this
			get acornTypeScript() {
				return acornTypeScript;
			}

			getTokenFromCodeInType(code: number): TokenType {
				if (code === 62) {
					return this.finishOp(tt.relational, 1);
				}
				if (code === 60) {
					return this.finishOp(tt.relational, 1);
				}
				if (code === 64) {
					++this.pos;
					return this.finishToken(tokTypes.at);
				}

				return super.getTokenFromCode(code);
			}

			readToken(code: number): any {
				if (!this.inType) {
					let context = this.curContext();
					if (context === tsTokContexts.tc_expr) return this.jsx_readToken();

					if (context === tsTokContexts.tc_oTag || context === tsTokContexts.tc_cTag) {
						if (isIdentifierStart(code)) return this.jsx_readWord();

						if (code == 62) {
							++this.pos;
							return this.finishToken(tokTypes.jsxTagEnd);
						}

						if ((code === 34 || code === 39) && context == tsTokContexts.tc_oTag)
							return this.jsx_readString(code);
					}

					if (code === 60 && this.exprAllowed && this.input.charCodeAt(this.pos + 1) !== 33) {
						++this.pos;
						if (options?.jsx) {
							return this.finishToken(tokTypes.jsxTagStart);
						} else {
							return this.finishToken(tt.relational, '<');
						}
					}
				}
				return super.readToken(code);
			}

			getTokenFromCode(code: number): TokenType {
				if (code === 0x85) {
					++this.pos;
					return this.nextToken();
				}

				if (this.inType) {
					return this.getTokenFromCodeInType(code);
				}

				if (code === 64) {
					++this.pos;
					return this.finishToken(tokTypes.at);
				}

				return super.getTokenFromCode(code);
			}

			isAbstractClass(): boolean {
				return this.ts_isContextual(tokTypes.abstract) && this.lookahead().type === tt._class;
			}

			isDeclareClass(): boolean {
				if (!this.ts_isContextual(tokTypes.declare)) return false;

				const afterDeclare = this.nextTokenStart();
				if (this.isUnparsedContextual(afterDeclare, 'class')) return true;
				if (!this.isUnparsedContextual(afterDeclare, 'abstract')) return false;

				const afterAbstract = this.nextTokenStartSince(afterDeclare + 'abstract'.length);
				return this.isUnparsedContextual(afterAbstract, 'class');
			}

			finishNode(node, type: string) {
				if (node.type !== '' && node.end !== 0) {
					return node;
				}

				return super.finishNode(node, type);
			}

			tryParse<T extends Node | ReadonlyArray<Node>>(
				fn: (abort: () => never) => T
			):
				| TryParse<T, null, false, false, null>
				| TryParse<null, SyntaxError, true, false, FailedParseBranch>
				| TryParse<null, null, false, true, FailedParseBranch> {
				const abortSignal = {};
				const frame = this.beginParseEffectScope();
				let node: T;

				try {
					node = fn(() => {
						throw abortSignal;
					});
				} catch (error) {
					const aborted = error === abortSignal;
					if (!aborted && !(error instanceof SyntaxError)) {
						this.parseEffects.rollback(frame);
						throw error;
					}

					const failState: FailedParseBranch = {
						events: this.parseEffects.rollbackWithEvents(frame),
						selected: false
					};

					return aborted
						? { node: null, error: null, thrown: false, aborted: true, failState }
						: {
								node: null,
								error: error as SyntaxError,
								thrown: true,
								aborted: false,
								failState
							};
				}

				this.parseEffects.commit(frame);
				return {
					node,
					error: null,
					thrown: false,
					aborted: false,
					failState: null
				};
			}

			setOptionalParametersError(refExpressionErrors: any, resultError?: any) {
				refExpressionErrors.optionalParametersLoc = resultError?.loc ?? this.startLoc;
			}

			// used after we have finished parsing types
			reScan_lt_gt() {
				if (this.type === tt.relational) {
					this.pos -= 1;
					this.readToken_lt_gt(this.fullCharCodeAtPos());
				}
			}

			reScan_lt() {
				const { type } = this;
				if (type === tt.bitShift) {
					this.pos -= 2;
					this.finishOp(tt.relational, 1);
					return tt.relational;
				}
				return type;
			}

			resetEndLocation(
				node: any,
				endPos: number = this.lastTokEnd,
				endLoc: Position = this.lastTokEndLoc
			): void {
				node.end = endPos;
				node.loc.end = endLoc;
				if (this.options.ranges) node.range[1] = endPos;
			}

			startNodeAtNode(type: Node): any {
				return super.startNodeAt(type.start, type.loc.start);
			}

			nextTokenStart(): number {
				return this.nextTokenStartSince(this.pos);
			}

			tsHasSomeModifiers(member: any, modifiers: readonly TsModifier[]): boolean {
				return modifiers.some((modifier) => {
					if (tsIsAccessModifier(modifier)) {
						return member.accessibility === modifier;
					}
					return !!member[modifier];
				});
			}

			tsIsStartOfStaticBlocks() {
				return this.isContextual('static') && this.lookaheadCharCode() === 123;
			}

			tsCheckForInvalidTypeCasts(items: Array<undefined | null | any>) {
				items.forEach((node) => {
					if (node?.type === 'TSTypeCastExpression') {
						this.raise(node.typeAnnotation.start, TypeScriptError.UnexpectedTypeAnnotation);
					}
				});
			}

			atPossibleAsyncArrow(base: any): boolean {
				return (
					base.type === 'Identifier' &&
					base.name === 'async' &&
					this.lastTokEnd === base.end &&
					!this.canInsertSemicolon() &&
					base.end - base.start === 5 &&
					base.start === this.potentialArrowAt
				);
			}

			tsIsIdentifier(): boolean {
				// TODO: actually a bit more complex in TypeScript, but shouldn't matter.
				// See https://github.com/Microsoft/TypeScript/issues/15008
				return tokenIsIdentifier(this.type);
			}

			tsTryParseTypeOrTypePredicateAnnotation() {
				return this.match(tt.colon)
					? this.tsParseTypeOrTypePredicateAnnotation(tt.colon)
					: undefined;
			}

			tsTryParseGenericAsyncArrowFunction(
				startPos: number,
				startLoc: Position,
				forInit: boolean
			): any | undefined | null {
				if (!this.tsMatchLeftRelational()) {
					return undefined;
				}

				const oldMaybeInArrowParameters = this.maybeInArrowParameters;
				const oldYieldPos = this.yieldPos;
				const oldAwaitPos = this.awaitPos;
				this.maybeInArrowParameters = true;
				this.yieldPos = 0;
				this.awaitPos = 0;

				const res = this.tsTryParseAndCatch(() => {
					const node = this.startNodeAt(startPos, startLoc);
					node.typeParameters = this.tsParseTypeParameters(this.tsParseConstModifier);
					// Don't use overloaded parseFunctionParams which would look for "<" again.

					super.parseFunctionParams(node);
					node.returnType = this.tsTryParseTypeOrTypePredicateAnnotation();

					this.expect(tt.arrow);
					return node;
				});

				this.yieldPos = oldYieldPos;
				this.awaitPos = oldAwaitPos;
				this.maybeInArrowParameters = oldMaybeInArrowParameters;

				if (!res) {
					return undefined;
				}

				return this.parseArrowExpression(res, res.params, /* async */ true, /* forInit */ forInit);
			}

			// Used when parsing type arguments from ES productions, where the first token
			// has been created without state.inType. Thus we need to rescan the lt token.
			tsParseTypeArgumentsInExpression(): Node | void {
				if (this.reScan_lt() !== tt.relational) {
					return undefined;
				}
				return this.tsParseTypeArguments(true);
			}

			tsInNoContext<T>(cb: () => T): T {
				const oldContext = this.context;
				this.context = [oldContext[0]];
				try {
					return cb();
				} finally {
					this.context = oldContext;
				}
			}

			tsTryParseTypeAnnotation(): Node | undefined | null {
				return this.match(tt.colon) ? this.tsParseTypeAnnotation() : undefined;
			}

			isUnparsedContextual(nameStart: number, name: string): boolean {
				const nameEnd = nameStart + name.length;
				if (this.input.slice(nameStart, nameEnd) === name) {
					const nextCh = this.input.charCodeAt(nameEnd);
					return !(
						isIdentifierChar(nextCh) ||
						// check if `nextCh is between 0xd800 - 0xdbff,
						// if `nextCh` is NaN, `NaN & 0xfc00` is 0, the function
						// returns true
						(nextCh & 0xfc00) === 0xd800
					);
				}
				return false;
			}

			isAbstractConstructorSignature(): boolean {
				return this.ts_isContextual(tokTypes.abstract) && this.lookahead().type === tt._new;
			}

			nextTokenStartSince(pos: number): number {
				skipWhiteSpace.lastIndex = pos;
				return skipWhiteSpace.test(this.input) ? skipWhiteSpace.lastIndex : pos;
			}

			lookaheadCharCode(): number {
				return this.input.charCodeAt(this.nextTokenStart());
			}

			createLookaheadState() {
				this.value = null;
				this.context = [this.curContext()];
			}

			getCurLookaheadState(): LookaheadState {
				return {
					endLoc: this.endLoc,
					lastTokEnd: this.lastTokEnd,
					lastTokStart: this.lastTokStart,
					lastTokStartLoc: this.lastTokStartLoc,
					pos: this.pos,
					value: this.value,
					type: this.type,
					exprAllowed: this.exprAllowed,
					start: this.start,
					end: this.end,
					context: this.context,
					startLoc: this.startLoc,
					lastTokEndLoc: this.lastTokEndLoc,
					curLine: this.curLine,
					lineStart: this.lineStart,
					containsEsc: this.containsEsc
				};
			}

			// Token-only restore. Callers handle `context` separately according to
			// whether they need checkpoint identity restoration or a detached copy.
			setLookaheadTokenState(state: LookaheadState) {
				this.pos = state.pos;
				this.value = state.value;
				this.exprAllowed = state.exprAllowed;
				this.endLoc = state.endLoc;
				this.lastTokEnd = state.lastTokEnd;
				this.lastTokStart = state.lastTokStart;
				this.lastTokStartLoc = state.lastTokStartLoc;
				this.type = state.type;
				this.start = state.start;
				this.end = state.end;
				this.startLoc = state.startLoc;
				this.lastTokEndLoc = state.lastTokEndLoc;
				this.curLine = state.curLine;
				this.lineStart = state.lineStart;
				this.containsEsc = state.containsEsc;
			}

			setLookaheadState(state: LookaheadState) {
				this.setLookaheadTokenState(state);
				this.context = state.context && state.context.slice();
			}

			beginParseEffectScope() {
				return this.parseEffects.begin();
			}

			selectTryParseResult(result: { failState: FailedParseBranch | null }): void {
				const failedBranch = result.failState;
				if (!failedBranch) return;
				if (failedBranch.selected) {
					throw new Error('A parse branch result can only be selected once');
				}

				failedBranch.selected = true;
				this.parseEffects.replay(failedBranch.events);
			}

			// Utilities

			tsLookAhead<T>(f: () => T): T {
				const frame = this.beginParseEffectScope();

				try {
					return f();
				} finally {
					this.parseEffects.rollback(frame);
				}
			}

			lookahead(number?: number): LookaheadState {
				const oldState = this.getCurLookaheadState();
				const oldContext = this.context;
				const oldPreValue = this.preValue;
				const oldPreToken = this.preToken;
				const oldIsLookahead = this.isLookahead;

				try {
					this.createLookaheadState();
					this.isLookahead = true;

					if (number !== undefined) {
						for (let i = 0; i < number; i++) {
							this.nextToken();
						}
					} else {
						this.nextToken();
					}

					return this.getCurLookaheadState();
				} finally {
					this.setLookaheadTokenState(oldState);
					this.context = oldContext;
					this.preValue = oldPreValue;
					this.preToken = oldPreToken;
					this.isLookahead = oldIsLookahead;
				}
			}

			readWord() {
				let word = this.readWord1();
				let type = tt.name;

				if (this.keywords.test(word)) {
					type = keywordTypes[word];
				} else if (keywordsRegExp.test(word)) {
					type = tokTypes[word];
				}

				return this.finishToken(type, word);
			}

			skipBlockComment() {
				let startLoc;
				if (!this.isLookahead) startLoc = this.options.onComment && this.curPosition();
				let start = this.pos,
					end = this.input.indexOf('*/', (this.pos += 2));
				if (end === -1) this.raise(this.pos - 2, 'Unterminated comment');
				this.pos = end + 2;
				if (this.options.locations) {
					for (
						let nextBreak, pos = start;
						(nextBreak = nextLineBreak(this.input, pos, this.pos)) > -1;

					) {
						++this.curLine;
						pos = this.lineStart = nextBreak;
					}
				}

				if (this.isLookahead) return;

				if (this.options.onComment) {
					this.options.onComment(
						true,
						this.input.slice(start + 2, end),
						start,
						this.pos,
						startLoc,
						this.curPosition()
					);
				}
			}

			skipLineComment(startSkip) {
				let start = this.pos;
				let startLoc;
				if (!this.isLookahead) startLoc = this.options.onComment && this.curPosition();
				let ch = this.input.charCodeAt((this.pos += startSkip));
				while (this.pos < this.input.length && !isNewLine(ch)) {
					ch = this.input.charCodeAt(++this.pos);
				}

				if (this.isLookahead) return;

				if (this.options.onComment) {
					this.options.onComment(
						false,
						this.input.slice(start + startSkip, this.pos),
						start,
						this.pos,

						startLoc,
						this.curPosition()
					);
				}
			}

			finishToken(type: TokenType, val?: string): any {
				this.preValue = this.value;
				this.preToken = this.type;

				this.end = this.pos;
				if (this.options.locations) this.endLoc = this.curPosition();
				let prevType = this.type;
				this.type = type;
				this.value = val;

				if (!this.isLookahead) {
					this.updateContext(prevType);
				}
			}

			resetStartLocation(node: Node, start: number, startLoc: Position): void {
				node.start = start;
				node.loc.start = startLoc;
				if (this.options.ranges) node.range[0] = start;
			}

			isLineTerminator(): boolean {
				return this.eat(tt.semi) || super.canInsertSemicolon();
			}

			hasFollowingLineBreak(): boolean {
				skipWhiteSpaceToLineBreak.lastIndex = this.end;
				return skipWhiteSpaceToLineBreak.test(this.input);
			}

			addExtra(node: any, key: string, value: any, enumerable: boolean = true): void {
				if (!node) return;
				const extra = (node.extra = node.extra || {});
				if (enumerable) {
					extra[key] = value;
				} else {
					Object.defineProperty(extra, key, { enumerable, value });
				}
			}

			/**
			 * Test if current token is a literal property name
			 * https://tc39.es/ecma262/#prod-LiteralPropertyName
			 * LiteralPropertyName:
			 *   IdentifierName
			 *   StringLiteral
			 *   NumericLiteral
			 *   BigIntLiteral
			 */
			isLiteralPropertyName(): boolean {
				return tokenIsLiteralPropertyName(this.type);
			}

			hasPrecedingLineBreak(): boolean {
				return lineBreak.test(this.input.slice(this.lastTokEnd, this.start));
			}

			createIdentifier(node: Omit<any, 'type'>, name: string): any {
				node.name = name;
				return this.finishNode(node, 'Identifier');
			}

			/**
			 * Reset the start location of node to the start location of locationNode
			 */
			resetStartLocationFromNode(node: Node, locationNode: Node): void {
				this.resetStartLocation(node, locationNode.start, locationNode.loc.start);
			}

			// This is used in flow and typescript plugin
			// Determine whether a parameter is a this param
			isThisParam(param: any): boolean {
				return param.type === 'Identifier' && param.name === 'this';
			}

			isLookaheadContextual(name: string): boolean {
				const next = this.nextTokenStart();
				return this.isUnparsedContextual(next, name);
			}

			/**
			 * ts type isContextual
			 * @param {TokenType} type
			 * @param {TokenType} token
			 * @returns {boolean}
			 * */
			ts_type_isContextual(type: TokenType, token: TokenType): boolean {
				return type === token && !this.containsEsc;
			}

			/**
			 * ts isContextual
			 * @param {TokenType} token
			 * @returns {boolean}
			 * */
			ts_isContextual(token: TokenType): boolean {
				return this.type === token && !this.containsEsc;
			}

			ts_isContextualWithState(state: LookaheadState, token: TokenType): boolean {
				return state.type === token && !state.containsEsc;
			}

			isContextualWithState(keyword: string, state: LookaheadState): boolean {
				return state.type === tt.name && state.value === keyword && !state.containsEsc;
			}

			tsIsStartOfMappedType(): boolean {
				this.next();
				if (this.eat(tt.plusMin)) {
					return this.ts_isContextual(tokTypes.readonly);
				}
				if (this.ts_isContextual(tokTypes.readonly)) {
					this.next();
				}
				if (!this.match(tt.bracketL)) {
					return false;
				}
				this.next();
				if (!this.tsIsIdentifier()) {
					return false;
				}
				this.next();
				return this.match(tt._in);
			}

			tsInDisallowConditionalTypesContext<T>(cb: () => T): T {
				const oldInDisallowConditionalTypesContext = this.inDisallowConditionalTypesContext;
				this.inDisallowConditionalTypesContext = true;
				try {
					return cb();
				} finally {
					this.inDisallowConditionalTypesContext = oldInDisallowConditionalTypesContext;
				}
			}

			tsTryParseType(): Node | undefined | null {
				return this.tsEatThenParseType(tt.colon);
			}

			/**
			 * Whether current token matches given type
			 *
			 * @param {TokenType} type
			 * @returns {boolean}
			 * @memberof Tokenizer
			 */
			match(type: TokenType): boolean {
				return this.type === type;
			}

			matchJsx(type: string): boolean {
				return this.type === acornTypeScript.tokTypes[type];
			}

			ts_eatWithState(type: TokenType, nextCount: number, state: LookaheadState) {
				const targetType = state.type;

				if (type === targetType) {
					for (let i = 0; i < nextCount; i++) {
						this.next();
					}

					return true;
				} else {
					return false;
				}
			}

			ts_eatContextualWithState(name: string, nextCount: number, state: LookaheadState) {
				if (keywordsRegExp.test(name)) {
					if (this.ts_isContextualWithState(state, tokTypes[name])) {
						for (let i = 0; i < nextCount; i++) {
							this.next();
						}
						return true;
					}

					return false;
				} else {
					if (!this.isContextualWithState(name, state)) return false;

					for (let i = 0; i < nextCount; i++) {
						this.next();
					}
					return true;
				}
			}

			canHaveLeadingDecorator(): boolean {
				return this.match(tt._class) || this.isAbstractClass() || this.isDeclareClass();
			}

			eatContextual(name: string) {
				if (keywordsRegExp.test(name)) {
					if (this.ts_isContextual(tokTypes[name])) {
						this.next();
						return true;
					}
					return false;
				} else {
					return super.eatContextual(name);
				}
			}

			tsIsExternalModuleReference(): boolean {
				return this.isContextual('require') && this.lookaheadCharCode() === 40;
			}

			tsParseExternalModuleReference() {
				const node = this.startNode();
				this.expectContextual('require');
				this.expect(tt.parenL);
				if (!this.match(tt.string)) {
					this.unexpected();
				}
				// For compatibility to estree we cannot call parseLiteral directly here
				node.expression = this.parseExprAtom();
				this.expect(tt.parenR);
				return this.finishNode(node, 'TSExternalModuleReference');
			}

			tsParseEntityName(allowReservedWords: boolean = true): Node {
				let entity = this.parseIdent(allowReservedWords);
				while (this.eat(tt.dot)) {
					const node = this.startNodeAtNode(entity);

					node.left = entity;

					node.right = this.parseIdent(allowReservedWords);
					entity = this.finishNode(node, 'TSQualifiedName');
				}
				return entity;
			}

			tsParseEnumMember(): Node {
				const node = this.startNode();
				// Computed property names are grammar errors in an enum, so accept just string literal or identifier.
				node.id = this.match(tt.string)
					? this.parseLiteral(this.value)
					: this.parseIdent(/* liberal */ true);
				if (this.eat(tt.eq)) {
					node.initializer = this.parseMaybeAssign();
				}
				return this.finishNode(node, 'TSEnumMember');
			}

			tsParseEnumDeclaration(
				node: any,
				properties: {
					const?: true;
					declare?: true;
				} = {}
			): any {
				if (properties.const) node.const = true;
				if (properties.declare) node.declare = true;
				this.expectContextual('enum');
				node.id = this.parseIdent();
				const bindingType = properties.const
					? acornScope.BIND_TS_CONST_ENUM
					: acornScope.BIND_TS_ENUM;
				this.checkLValSimple(node.id, bindingType);

				this.expect(tt.braceL);
				node.members = this.tsParseDelimitedList('EnumMembers', this.tsParseEnumMember.bind(this));
				this.exprAllowedAfterDeclarationBody();
				this.expect(tt.braceR);
				return this.finishNode(node, 'TSEnumDeclaration');
			}

			tsParseModuleBlock(): Node {
				const node = this.startNode();
				this.enterScope(TS_SCOPE_OTHER);
				this.expect(tt.braceL);
				// Inside of a module block is considered "top-level", meaning it can have imports and exports.
				node.body = [];
				while (this.type !== tt.braceR) {
					let stmt = this.parseStatement(null, true);
					node.body.push(stmt);
				}
				this.exprAllowedAfterDeclarationBody();
				this.next();
				super.exitScope();
				return this.finishNode(node, 'TSModuleBlock');
			}

			tsParseAmbientExternalModuleDeclaration(node: any): any {
				if (this.ts_isContextual(tokTypes.global)) {
					node.global = true;

					node.id = this.parseIdent();
				} else if (this.match(tt.string)) {
					node.id = this.parseLiteral(this.value);
				} else {
					this.unexpected();
				}
				if (this.match(tt.braceL)) {
					this.enterScope(TS_SCOPE_TS_MODULE);

					node.body = this.tsParseModuleBlock();

					super.exitScope();

					// Whatever a `declare global` block declares merges into the global scope,
					// so the surrounding file can re-export it:
					// `declare global { class Model {} } export { Model };`.
					if (node.global) {
						for (let stmt of node.body.body) {
							if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) {
								stmt = stmt.declaration;
							}
							if (stmt.type === 'VariableDeclaration') {
								for (const decl of stmt.declarations) {
									if (decl.id.type === 'Identifier') {
										this.declareName(
											decl.id.name,
											acornScope.BIND_FLAGS_TS_EXPORT_ONLY,
											decl.id.start
										);
									}
								}
							} else if (stmt.id && stmt.id.type === 'Identifier') {
								this.declareName(stmt.id.name, acornScope.BIND_FLAGS_TS_EXPORT_ONLY, stmt.id.start);
							}
						}
					}
				} else {
					super.semicolon();
				}

				return this.finishNode(node, 'TSModuleDeclaration');
			}

			tsTryParseDeclare(nany: any): any | undefined | null {
				if (this.isLineTerminator()) {
					return;
				}
				let starttype = this.type;
				let kind: 'let' | null;

				if (this.isContextual('let')) {
					starttype = tt._var;
					kind = 'let' as const;
				}

				return this.tsInAmbientContext(() => {
					if (starttype === tt._function) {
						nany.declare = true;

						return this.parseFunctionStatement(
							nany,
							/* async */ false,
							/* declarationPosition */ true
						);
					}

					if (starttype === tt._class) {
						// While this is also set by tsParseExpressionStatement, we need to set it
						// before parsing the class declaration to know how to register it in the scope.
						nany.declare = true;
						return this.parseClass(nany, true);
					}

					if (starttype === tokTypes.enum) {
						return this.tsParseEnumDeclaration(nany, { declare: true });
					}

					if (starttype === tokTypes.global) {
						return this.tsParseAmbientExternalModuleDeclaration(nany);
					}

					if (starttype === tt._const || starttype === tt._var) {
						if (!this.match(tt._const) || !this.isLookaheadContextual('enum')) {
							nany.declare = true;
							return this.parseVarStatement(nany, kind || this.value, true);
						}

						// `const enum = 0;` not allowed because "enum" is a strict mode reserved word.

						this.expect(tt._const);
						return this.tsParseEnumDeclaration(nany, {
							const: true,
							declare: true
						});
					}

					if (starttype === tokTypes.interface) {
						const result = this.tsParseInterfaceDeclaration(nany, {
							declare: true
						});
						if (result) return result;
					}

					if (tokenIsIdentifier(starttype)) {
						return this.tsParseDeclaration(nany, this.value, /* next */ true);
					}
				});
			}

			tsIsListTerminator(kind: any): boolean {
				switch (kind) {
					case 'EnumMembers':
					case 'TypeMembers':
						return this.match(tt.braceR);
					case 'HeritageClauseElement':
						return this.match(tt.braceL);
					case 'TupleElementTypes':
						return this.match(tt.bracketR);
					case 'TypeParametersOrArguments':
						return this.tsMatchRightRelational();
				}
			}

			/**
			 * If !expectSuccess, returns undefined instead of failing to parse.
			 * If expectSuccess, parseElement should always return a defined value.
			 */
			tsParseDelimitedListWorker<T extends Node>(
				kind: any,
				parseElement: () => T | undefined | null,
				expectSuccess: boolean,
				refTrailingCommaPos?: {
					value: number;
				}
			): T[] | undefined | null {
				const result = [];
				let trailingCommaPos = -1;

				for (;;) {
					if (this.tsIsListTerminator(kind)) {
						break;
					}
					trailingCommaPos = -1;

					const element = parseElement();
					if (element == null) {
						return undefined;
					}
					result.push(element);

					if (this.eat(tt.comma)) {
						trailingCommaPos = this.lastTokStart;
						continue;
					}

					if (this.tsIsListTerminator(kind)) {
						break;
					}

					if (expectSuccess) {
						// This will fail with an error about a missing comma
						this.expect(tt.comma);
					}
					return undefined;
				}

				if (refTrailingCommaPos) {
					refTrailingCommaPos.value = trailingCommaPos;
				}

				return result;
			}

			tsParseDelimitedList<T extends Node>(
				kind: any,
				parseElement: () => T,
				refTrailingCommaPos?: {
					value: number;
				}
			): T[] {
				return nonNull(
					this.tsParseDelimitedListWorker(
						kind,
						parseElement,
						/* expectSuccess */ true,
						refTrailingCommaPos
					)
				);
			}

			tsParseBracketedList<T extends Node>(
				kind: any,
				parseElement: () => T,
				bracket: boolean,
				skipFirstToken: boolean,
				refTrailingCommaPos?: {
					value: number;
				}
			): T[] {
				if (!skipFirstToken) {
					if (bracket) {
						this.expect(tt.bracketL);
					} else {
						this.expect(tt.relational);
					}
				}

				const result = this.tsParseDelimitedList(kind, parseElement, refTrailingCommaPos);

				if (bracket) {
					this.expect(tt.bracketR);
				} else {
					this.expect(tt.relational);
				}

				return result;
			}

			tsParseTypeParameterName(): any {
				return this.parseIdent();
			}

			tsEatThenParseType(token: TokenType): Node | typeof undefined {
				return !this.match(token) ? undefined : this.tsNextThenParseType();
			}

			tsExpectThenParseType(token: TokenType): Node {
				return this.tsDoThenParseType(() => this.expect(token));
			}

			tsNextThenParseType(): Node {
				return this.tsDoThenParseType(() => this.next());
			}

			tsDoThenParseType(cb: () => void): Node {
				return this.tsInType(() => {
					cb();
					return this.tsParseType();
				});
			}

			tsSkipParameterStart(): boolean {
				if (tokenIsIdentifier(this.type) || this.match(tt._this)) {
					this.next();
					return true;
				}

				if (this.match(tt.braceL)) {
					// Return true if we can parse an object pattern without errors
					try {
						this.parseObj(true);
						return true;
					} catch {
						return false;
					}
				}

				if (this.match(tt.bracketL)) {
					this.next();
					try {
						this.parseBindingList(tt.bracketR, true, true);
						return true;
					} catch {
						return false;
					}
				}

				return false;
			}

			tsIsUnambiguouslyStartOfFunctionType(): boolean {
				this.next();
				if (this.match(tt.parenR) || this.match(tt.ellipsis)) {
					// ( )
					// ( ...
					return true;
				}
				if (this.tsSkipParameterStart()) {
					if (
						this.match(tt.colon) ||
						this.match(tt.comma) ||
						this.match(tt.question) ||
						this.match(tt.eq)
					) {
						// ( xxx :
						// ( xxx ,
						// ( xxx ?
						// ( xxx =
						return true;
					}
					if (this.match(tt.parenR)) {
						this.next();
						if (this.match(tt.arrow)) {
							// ( xxx ) =>
							return true;
						}
					}
				}
				return false;
			}

			tsIsStartOfFunctionType() {
				if (this.tsMatchLeftRelational()) {
					return true;
				}
				return (
					this.match(tt.parenL) &&
					this.tsLookAhead(this.tsIsUnambiguouslyStartOfFunctionType.bind(this))
				);
			}

			tsInAllowConditionalTypesContext<T>(cb: () => T): T {
				const oldInDisallowConditionalTypesContext = this.inDisallowConditionalTypesContext;
				this.inDisallowConditionalTypesContext = false;
				try {
					return cb();
				} finally {
					this.inDisallowConditionalTypesContext = oldInDisallowConditionalTypesContext;
				}
			}

			tsParseBindingListForSignature(): Array<any> {
				return super.parseBindingList(tt.parenR, true, true).map((pattern) => {
					if (
						pattern.type !== 'Identifier' &&
						pattern.type !== 'RestElement' &&
						pattern.type !== 'ObjectPattern' &&
						pattern.type !== 'ArrayPattern'
					) {
						this.raise(
							pattern.start,
							TypeScriptError.UnsupportedSignatureParameterKind({ type: pattern.type })
						);
					}
					return pattern as any;
				});
			}

			tsParseTypePredicateAsserts(): boolean {
				if (this.type !== tokTypes.asserts) {
					return false;
				}
				const containsEsc = this.containsEsc;
				this.next();
				if (!tokenIsIdentifier(this.type) && !this.match(tt._this)) {
					return false;
				}

				if (containsEsc) {
					this.raise(this.lastTokStart, 'Escape sequence in keyword' + ' asserts');
				}

				return true;
			}

			tsParseThisTypeNode() {
				const node = this.startNode();
				this.next();
				return this.finishNode(node, 'TSThisType');
			}

			tsParseTypeAnnotation(eatColon = true, t: any = this.startNode()): any {
				this.tsInType(() => {
					if (eatColon) this.expect(tt.colon);
					t.typeAnnotation = this.tsParseType();
				});
				return this.finishNode(t, 'TSTypeAnnotation');
			}

			tsParseThisTypePredicate(lhs: any) {
				this.next();
				const node = this.startNodeAtNode(lhs);
				node.parameterName = lhs;
				node.typeAnnotation = this.tsParseTypeAnnotation(/* eatColon */ false);
				node.asserts = false;
				return this.finishNode(node, 'TSTypePredicate');
			}

			tsParseThisTypeOrThisTypePredicate(): any {
				const thisKeyword = this.tsParseThisTypeNode();
				if (this.isContextual('is') && !this.hasPrecedingLineBreak()) {
					return this.tsParseThisTypePredicate(thisKeyword);
				} else {
					return thisKeyword;
				}
			}

			tsParseTypePredicatePrefix(): any | undefined | null {
				const id = this.parseIdent();
				if (this.isContextual('is') && !this.hasPrecedingLineBreak()) {
					this.next();
					return id;
				}
			}

			tsParseTypeOrTypePredicateAnnotation(returnToken: TokenType): Node {
				return this.tsInType(() => {
					const t = this.startNode();
					this.expect(returnToken);
					const node = this.startNode();
					const typePredicateVariable =
						this.tsIsIdentifier() && this.tsTryParse(this.tsParseTypePredicatePrefix.bind(this));

					if (typePredicateVariable) {
						const type = this.tsParseTypeAnnotation(/* eatColon */ false);
						node.parameterName = typePredicateVariable;
						node.typeAnnotation = type;
						node.asserts = false;
						t.typeAnnotation = this.finishNode(node, 'TSTypePredicate');
						return this.finishNode(t, 'TSTypeAnnotation');
					}

					const asserts = !!this.tsTryParse(this.tsParseTypePredicateAsserts.bind(this));

					if (asserts && this.match(tt._this)) {
						// When asserts is false, thisKeyword is handled by tsParseNonArrayType
						// : asserts this is type
						let thisTypePredicate = this.tsParseThisTypeOrThisTypePredicate();
						// if it turns out to be a `TSThisType`, wrap it with `TSTypePredicate`
						// : asserts this
						if (thisTypePredicate.type === 'TSThisType') {
							node.parameterName = thisTypePredicate;
							node.asserts = true;
							node.typeAnnotation = null;
							thisTypePredicate = this.finishNode(node, 'TSTypePredicate');
						} else {
							this.resetStartLocationFromNode(thisTypePredicate, node);

							thisTypePredicate.asserts = true;
						}
						t.typeAnnotation = thisTypePredicate;
						return this.finishNode(t, 'TSTypeAnnotation');
					}

					const assertedTypePredicateVariable =
						asserts &&
						this.tsIsIdentifier() &&
						this.tsTryParse(this.tsParseTypePredicatePrefix.bind(this));

					if (!assertedTypePredicateVariable) {
						if (!asserts) {
							// : type
							return this.tsParseTypeAnnotation(/* eatColon */ false, t);
						}
						// : asserts foo

						node.parameterName = this.parseIdent();
						node.asserts = asserts;
						node.typeAnnotation = null;
						t.typeAnnotation = this.finishNode(node, 'TSTypePredicate');
						return this.finishNode(t, 'TSTypeAnnotation');
					}

					// : asserts foo is type
					const type = this.tsParseTypeAnnotation(/* eatColon */ false);
					node.parameterName = assertedTypePredicateVariable;
					node.typeAnnotation = type;
					node.asserts = asserts;
					t.typeAnnotation = this.finishNode(node, 'TSTypePredicate');
					return this.finishNode(t, 'TSTypeAnnotation');
				});
			}

			// Note: In TypeScript implementation we must provide `yieldContext` and `awaitContext`,
			// but here it's always false, because this is only used for types.
			tsFillSignature(returnToken: TokenType, signature: any): void {
				// Arrow fns *must* have return token (`=>`). Normal functions can omit it.
				const returnTokenRequired = returnToken === tt.arrow;

				// https://github.com/babel/babel/issues/9231
				const paramsKey = 'parameters';
				const returnTypeKey = 'typeAnnotation';
				signature.typeParameters = this.tsTryParseTypeParameters();
				this.expect(tt.parenL);
				signature[paramsKey] = this.tsParseBindingListForSignature();
				if (returnTokenRequired) {
					signature[returnTypeKey] = this.tsParseTypeOrTypePredicateAnnotation(returnToken);
				} else if (this.match(returnToken)) {
					signature[returnTypeKey] = this.tsParseTypeOrTypePredicateAnnotation(returnToken);
				}
			}

			tsTryNextParseConstantContext(): Node | undefined | null {
				if (this.lookahead().type !== tt._const) return null;

				this.next();
				const typeReference = this.tsParseTypeReference();

				// If the type reference has type parameters, then you are using it as a
				// type and not as a const signifier. We'll *never* be able to find this
				// name, since const isn't allowed as a type name. So in this instance we
				// get to pretend we're the type checker.
				if (typeReference.typeParameters || typeReference.typeArguments) {
					this.raise(
						typeReference.typeName.start,
						TypeScriptError.CannotFindName({
							name: 'const'
						})
					);
				}

				return typeReference;
			}

			tsParseFunctionOrConstructorType(
				type: 'TSFunctionType' | 'TSConstructorType',
				abstract?: boolean
			) {
				const node = this.startNode();
				if (type === 'TSConstructorType') {
					node.abstract = !!abstract;
					if (abstract) this.next();
					this.next(); // eat `new`
				}
				this.tsInAllowConditionalTypesContext(() => this.tsFillSignature(tt.arrow, node));
				return this.finishNode(node, type);
			}

			tsParseUnionOrIntersectionType(
				kind: 'TSUnionType' | 'TSIntersectionType',
				parseConstituentType: () => Node,
				operator: TokenType
			): Node {
				const node = this.startNode();
				const hasLeadingOperator = this.eat(operator);
				const types = [];
				do {
					types.push(parseConstituentType());
				} while (this.eat(operator));
				if (types.length === 1 && !hasLeadingOperator) {
					return types[0];
				}
				node.types = types;
				return this.finishNode(node, kind);
			}

			tsCheckTypeAnnotationForReadOnly(node: any) {
				switch (node.typeAnnotation.type) {
					case 'TSTupleType':
					case 'TSArrayType':
						return;
					default:
						this.raise(node.start, TypeScriptError.UnexpectedReadonly);
				}
			}

			tsParseTypeOperator(): any {
				const node = this.startNode();
				const operator = this.value;
				this.next(); // eat operator
				node.operator = operator;
				node.typeAnnotation = this.tsParseTypeOperatorOrHigher();

				if (operator === 'readonly') {
					this.tsCheckTypeAnnotationForReadOnly(node);
				}

				return this.finishNode(node, 'TSTypeOperator');
			}

			tsParseConstraintForInferType() {
				if (this.eat(tt._extends)) {
					const constraint = this.tsInDisallowConditionalTypesContext(() => this.tsParseType());
					if (this.inDisallowConditionalTypesContext || !this.match(tt.question)) {
						return constraint;
					}
				}
			}

			tsParseInferType(): any {
				const node = this.startNode();
				this.expectContextual('infer');
				const typeParameter = this.startNode();
				typeParameter.name = this.tsParseTypeParameterName();
				typeParameter.constraint = this.tsTryParse(() => this.tsParseConstraintForInferType());
				node.typeParameter = this.finishNode(typeParameter, 'TSTypeParameter');
				return this.finishNode(node, 'TSInferType');
			}

			tsParseLiteralTypeNode(): any {
				const node = this.startNode();

				node.literal = (() => {
					switch (this.type) {
						case tt.num:
						// we don't need bigint type here
						// case tt.bigint:
						case tt.string:
						case tt._true:
						case tt._false:
							// For compatibility to estree we cannot call parseLiteral directly here
							return this.parseExprAtom();
						default:
							this.unexpected();
					}
				})();
				return this.finishNode(node, 'TSLiteralType');
			}

			tsParseImportType(): any {
				const node = this.startNode();
				this.expect(tt._import);
				this.expect(tt.parenL);
				if (!this.match(tt.string)) {
					this.raise(this.start, TypeScriptError.UnsupportedImportTypeArgument);
				}

				// For compatibility to estree we cannot call parseLiteral directly here
				node.argument = this.parseExprAtom();
				// TypeScript allows import attributes on an import type, which is how a type
				// pins the module's resolution mode:
				//   import('pkg', { with: { 'resolution-mode': 'require' } }).RequireInterface
				// The field is named to match acorn's own ImportExpression.options.
				node.options = this.eat(tt.comma) && !this.match(tt.parenR) ? this.parseExprAtom() : null;
				this.expect(tt.parenR);
				if (this.eat(tt.dot)) {
					// In this instance, the entity name will actually itself be a
					// qualifier, so allow it to be a reserved word as well.
					node.qualifier = this.tsParseEntityName();
				}
				if (this.tsMatchLeftRelational()) {
					node.typeArguments = this.tsParseTypeArguments();
				}
				return this.finishNode(node, 'TSImportType');
			}

			tsParseTypeQuery(): any {
				const node = this.startNode();
				this.expect(tt._typeof);
				if (this.match(tt._import)) {
					node.exprName = this.tsParseImportType();
				} else {
					node.exprName = this.tsParseEntityName();
				}
				if (!this.hasPrecedingLineBreak() && this.tsMatchLeftRelational()) {
					node.typeArguments = this.tsParseTypeArguments();
				}
				return this.finishNode(node, 'TSTypeQuery');
			}

			tsParseMappedTypeParameter(): any {
				const node = this.startNode();
				node.name = this.tsParseTypeParameterName();
				node.constraint = this.tsExpectThenParseType(tt._in);
				return this.finishNode(node, 'TSTypeParameter');
			}

			tsParseMappedType(): any {
				const node = this.startNode();
				this.expect(tt.braceL);

				if (this.match(tt.plusMin)) {
					node.readonly = this.value;
					this.next();
					this.expectContextual('readonly');
				} else if (this.eatContextual('readonly')) {
					node.readonly = true;
				}
				this.expect(tt.bracketL);
				node.typeParameter = this.tsParseMappedTypeParameter();
				node.nameType = this.eatContextual('as') ? this.tsParseType() : null;
				this.expect(tt.bracketR);

				if (this.match(tt.plusMin)) {
					node.optional = this.value;
					this.next();
					this.expect(tt.question);
				} else if (this.eat(tt.question)) {
					node.optional = true;
				}

				node.typeAnnotation = this.tsTryParseType();
				this.semicolon();
				this.expect(tt.braceR);

				return this.finishNode(node, 'TSMappedType');
			}

			tsParseTypeLiteral(): Node {
				const node = this.startNode();
				node.members = this.tsParseObjectTypeMembers();
				return this.finishNode(node, 'TSTypeLiteral');
			}

			tsIsTupleElementLabel(): boolean {
				if (!tokenIsKeywordOrIdentifier(this.type)) return false;

				const nextToken = this.lookahead();
				if (nextToken.type === tt.colon) return true;
				if (nextToken.type !== tt.question) return false;

				return this.lookahead(2).type === tt.colon;
			}

			tsParseTupleElementType(): any {
				// parses `...TsType[]`

				const startLoc = this.startLoc;
				const startPos = this['start'];
				const rest = this.eat(tt.ellipsis);
				let type: any;

				if (this.tsIsTupleElementLabel()) {
					const labeledNode = this.startNode();
					labeledNode.label = this.parseIdent(true);
					labeledNode.optional = this.eat(tt.question);
					this.expect(tt.colon);
					labeledNode.elementType = this.tsParseType();
					type = this.finishNode(labeledNode, 'TSNamedTupleMember');
				} else {
					type = this.tsParseType();
					const optional = this.eat(tt.question);
					if (this.eat(tt.colon)) {
						this.raise(type.start, TypeScriptError.InvalidTupleMemberLabel);
					}
					if (optional) {
						const optionalTypeNode = this.startNodeAtNode(type);

						optionalTypeNode.typeAnnotation = type;
						type = this.finishNode(optionalTypeNode, 'TSOptionalType');
					}
				}

				if (rest) {
					const restNode = this.startNodeAt(startPos, startLoc);
					restNode.typeAnnotation = type;
					type = this.finishNode(restNode, 'TSRestType');
				}

				return type;
			}

			tsParseTupleType(): any {
				const node = this.startNode();
				node.elementTypes = this.tsParseBracketedList(
					'TupleElementTypes',
					this.tsParseTupleElementType.bind(this),
					/* bracket */ true,
					/* skipFirstToken */ false
				);

				// Validate the elementTypes to ensure that no mandatory elements
				// follow optional elements
				let seenOptionalElement = false;
				node.elementTypes.forEach((elementNode) => {
					const { type } = elementNode;

					if (
						seenOptionalElement &&
						type !== 'TSRestType' &&
						type !== 'TSOptionalType' &&
						!(type === 'TSNamedTupleMember' && elementNode.optional)
					) {
						this.raise(elementNode.start, TypeScriptError.OptionalTypeBeforeRequired);
					}

					seenOptionalElement ||=
						(type === 'TSNamedTupleMember' && elementNode.optional) || type === 'TSOptionalType';

					// When checking labels, check the argument of the spread operator
					if (type === 'TSRestType') {
						elementNode = elementNode.typeAnnotation;
					}
				});

				return this.finishNode(node, 'TSTupleType');
			}

			tsParseTemplateLiteralType(): any {
				const node = this.startNode();
				node.literal = this.parseTemplate({ isTagged: false });
				return this.finishNode(node, 'TSLiteralType');
			}

			tsParseTypeReference(): any {
				const node = this.startNode();
				node.typeName = this.tsParseEntityName();
				if (!this.hasPrecedingLineBreak() && this.tsMatchLeftRelational()) {
					node.typeArguments = this.tsParseTypeArguments();
				}
				return this.finishNode(node, 'TSTypeReference');
			}

			tsMatchLeftRelational() {
				return this.match(tt.relational) && this.value === '<';
			}

			tsMatchRightRelational() {
				return this.match(tt.relational) && this.value === '>';
			}

			tsParseParenthesizedType(): any {
				const node = this.startNode();
				this.expect(tt.parenL);
				node.typeAnnotation = this.tsParseType();
				this.expect(tt.parenR);
				return this.finishNode(node, 'TSParenthesizedType');
			}

			tsParseNonArrayType(): Node {
				switch (this.type) {
					case tt.string:
					case tt.num:
					// we don't need bigint type here
					// case tt.bigint:
					case tt._true:
					case tt._false:
						return this.tsParseLiteralTypeNode();
					case tt.plusMin:
						if (this.value === '-') {
							const node = this.startNode();
							const nextToken = this.lookahead();
							if (
								nextToken.type !== tt.num
								// && nextToken.type !== tokTypes.bigint
							) {
								this.unexpected();
							}
							node.literal = this.parseMaybeUnary();
							return this.finishNode(node, 'TSLiteralType');
						}
						break;
					case tt._this:
						return this.tsParseThisTypeOrThisTypePredicate();
					case tt._typeof:
						return this.tsParseTypeQuery();
					case tt._import:
						return this.tsParseImportType();
					case tt.braceL:
						return this.tsLookAhead(this.tsIsStartOfMappedType.bind(this))
							? this.tsParseMappedType()
							: this.tsParseTypeLiteral();
					case tt.bracketL:
						return this.tsParseTupleType();
					case tt.parenL:
						// the following line will always be false
						// if (!this.options.createParenthesizedExpressions) {
						// const startPos = this.start
						// this.next()
						// const type = this.tsParseType()
						// this.expect(tt.parenR)
						// this.addExtra(type, 'parenthesized', true)
						// this.addExtra(type, 'parenStart', startPos)
						// return type
						// }

						return this.tsParseParenthesizedType();
					// parse template string here
					case tt.backQuote:
					case tt.dollarBraceL:
						return this.tsParseTemplateLiteralType();
					default: {
						const { type } = this;
						if (tokenIsKeywordOrIdentifier(type) || type === tt._void || type === tt._null) {
							const nodeType =
								type === tt._void
									? 'TSVoidKeyword'
									: type === tt._null
										? 'TSNullKeyword'
										: keywordTypeFromName(this.value);
							if (nodeType !== undefined && this.lookaheadCharCode() !== 46) {
								const node = this.startNode();
								this.next();
								return this.finishNode(node, nodeType);
							}
							return this.tsParseTypeReference();
						}
					}
				}
				this.unexpected();
			}

			tsParseArrayTypeOrHigher(): Node {
				let type = this.tsParseNonArrayType();
				while (!this.hasPrecedingLineBreak() && this.eat(tt.bracketL)) {
					if (this.match(tt.bracketR)) {
						const node = this.startNodeAtNode(type);
						node.elementType = type;
						this.expect(tt.bracketR);
						type = this.finishNode(node, 'TSArrayType');
					} else {
						const node = this.startNodeAtNode(type);
						node.objectType = type;
						node.indexType = this.tsParseType();
						this.expect(tt.bracketR);
						type = this.finishNode(node, 'TSIndexedAccessType');
					}
				}
				return type;
			}

			tsParseTypeOperatorOrHigher(): Node {
				const isTypeOperator = tokenIsTSTypeOperator(this.type) && !this.containsEsc;
				return isTypeOperator
					? this.tsParseTypeOperator()
					: this.isContextual('infer')
						? this.tsParseInferType()
						: this.tsInAllowConditionalTypesContext(() => this.tsParseArrayTypeOrHigher());
			}

			tsParseIntersectionTypeOrHigher(): Node {
				return this.tsParseUnionOrIntersectionType(
					'TSIntersectionType',
					this.tsParseTypeOperatorOrHigher.bind(this),
					tt.bitwiseAND
				);
			}

			tsParseUnionTypeOrHigher() {
				return this.tsParseUnionOrIntersectionType(
					'TSUnionType',
					this.tsParseIntersectionTypeOrHigher.bind(this),
					tt.bitwiseOR
				);
			}

			tsParseNonConditionalType(): any {
				if (this.tsIsStartOfFunctionType()) {
					return this.tsParseFunctionOrConstructorType('TSFunctionType');
				}
				if (this.match(tt._new)) {
					// As in `new () => Date`
					return this.tsParseFunctionOrConstructorType('TSConstructorType');
				} else if (this.isAbstractConstructorSignature()) {
					// As in `abstract new () => Date`
					return this.tsParseFunctionOrConstructorType('TSConstructorType', /* abstract */ true);
				}
				return this.tsParseUnionTypeOrHigher();
			}

			/** Be sure to be in a type context before calling this, using `tsInType`. */
			tsParseType(): any {
				// Need to set `state.inType` so that we don't parse JSX in a type context.
				assert(this.inType);
				const type = this.tsParseNonConditionalType();

				if (
					this.inDisallowConditionalTypesContext ||
					this.hasPrecedingLineBreak() ||
					!this.eat(tt._extends)
				) {
					return type;
				}
				const node = this.startNodeAtNode(type);
				node.checkType = type;
				node.extendsType = this.tsInDisallowConditionalTypesContext(() =>
					this.tsParseNonConditionalType()
				);
				this.expect(tt.question);
				node.trueType = this.tsInAllowConditionalTypesContext(() => this.tsParseType());
				this.expect(tt.colon);
				node.falseType = this.tsInAllowConditionalTypesContext(() => this.tsParseType());

				return this.finishNode(node, 'TSConditionalType');
			}

			tsIsUnambiguouslyIndexSignature() {
				this.next(); // Skip '{'
				if (tokenIsIdentifier(this.type)) {
					this.next();
					return this.match(tt.colon);
				}
				return false;
			}

			/**
			 * Runs `cb` in a type context.
			 * This should be called one token *before* the first type token,
			 * so that the call to `next()` is run in type context.
			 */
			tsInType<T>(cb: () => T): T {
				const oldInType = this.inType;
				this.inType = true;
				try {
					return cb();
				} finally {
					this.inType = oldInType;
				}
			}

			tsTryParseIndexSignature(node: any): any | undefined | null {
				if (
					!(
						this.match(tt.bracketL) &&
						this.tsLookAhead(this.tsIsUnambiguouslyIndexSignature.bind(this))
					)
				) {
					return undefined;
				}
				this.expect(tt.bracketL);
				const id = this.parseIdent();
				id.typeAnnotation = this.tsParseTypeAnnotation();
				this.resetEndLocation(id); // set end position to end of type
				this.expect(tt.bracketR);
				node.parameters = [id];

				const type = this.tsTryParseTypeAnnotation();
				if (type) node.typeAnnotation = type;
				this.tsParseTypeMemberSemicolon();
				return this.finishNode(node, 'TSIndexSignature');
			}

			// for better error recover
			tsParseNoneModifiers(node: any) {
				this.tsParseModifiers({
					modified: node,
					allowedModifiers: [],
					disallowedModifiers: ['in', 'out'],
					errorTemplate: TypeScriptError.InvalidModifierOnTypeParameterPositions
				});
			}

			tsParseConstModifier = (node: any) => {
				this.tsParseModifiers({
					modified: node,
					allowedModifiers: ['const'],
					// for better error recovery
					disallowedModifiers: ['in', 'out'],
					errorTemplate: TypeScriptError.InvalidModifierOnTypeParameterPositions
				});
			};

			tsParseTypeParameter(
				parseModifiers: (node: Node) => void = this.tsParseNoneModifiers.bind(this)
			): Node {
				const node = this.startNode();
				parseModifiers(node);
				node.name = this.tsParseTypeParameterName();
				node.constraint = this.tsEatThenParseType(tt._extends);
				node.default = this.tsEatThenParseType(tt.eq);
				return this.finishNode(node, 'TSTypeParameter');
			}

			tsParseTypeParameters(parseModifiers?: ((node) => void) | null) {
				const node = this.startNode();

				if (this.tsMatchLeftRelational() || this.matchJsx('jsxTagStart')) {
					this.next();
				} else {
					this.unexpected();
				}

				const refTrailingCommaPos = { value: -1 };

				node.params = this.tsParseBracketedList(
					'TypeParametersOrArguments',
					this.tsParseTypeParameter.bind(this, parseModifiers),
					/* bracket */ false,
					/* skipFirstToken */ true,
					refTrailingCommaPos
				);
				if (node.params.length === 0) {
					this.raise(this.start, TypeScriptError.EmptyTypeParameters);
				}
				if (refTrailingCommaPos.value !== -1) {
					this.addExtra(node, 'trailingComma', refTrailingCommaPos.value);
				}
				return this.finishNode(node, 'TSTypeParameterDeclaration');
			}

			tsTryParseTypeParameters(parseModifiers?: ((node) => void) | null) {
				if (this.tsMatchLeftRelational()) {
					return this.tsParseTypeParameters(parseModifiers);
				}
			}

			tsTryParse<T>(f: () => T | undefined | false): T | undefined {
				const frame = this.beginParseEffectScope();
				let result: T | undefined | false;

				try {
					result = f();
				} catch (error) {
					this.parseEffects.rollback(frame);
					throw error;
				}

				if (result !== undefined && result !== false) {
					this.parseEffects.commit(frame);
					return result;
				}

				this.parseEffects.rollback(frame);
				return undefined;
			}

			tsTokenCanFollowModifier() {
				return (
					(this.match(tt.bracketL) ||
						this.match(tt.braceL) ||
						this.match(tt.star) ||
						this.match(tt.ellipsis) ||
						this.match(tt.privateId) ||
						this.isLiteralPropertyName()) &&
					!this.hasPrecedingLineBreak()
				);
			}

			tsNextTokenCanFollowModifier() {
				// Note: TypeScript's implementation is much more complicated because
				// more things are considered modifiers there.
				// This implementation only handles modifiers not handled by @babel/parser itself. And "static".
				// TODO: Would be nice to avoid lookahead. Want a hasLineBreakUpNext() method...
				this.next(true);
				return this.tsTokenCanFollowModifier();
			}

			/** Parses a modifier matching one the given modifier names. */
			tsParseModifier<T extends TsModifier>(
				allowedModifiers: T[],
				stopOnStartOfClassStaticBlock?: boolean
			): T | undefined | null {
				const modifier = this.value as any;
				if (allowedModifiers.indexOf(modifier) !== -1 && !this.containsEsc) {
					if (stopOnStartOfClassStaticBlock && this.tsIsStartOfStaticBlocks()) {
						return undefined;
					}
					if (this.tsTryParse(this.tsNextTokenCanFollowModifier.bind(this))) {
						return modifier;
					}
				}
				return undefined;
			}

			tsParseModifiersByMap({
				modified,
				map
			}: {
				modified: ModifierBase;
				map: Record<string, any>;
			}) {
				for (const key of Object.keys(map)) {
					modified[key] = map[key];
				}
			}

			/** Parses a list of modifiers, in any order.
			 *  If you need a specific order, you must call this function multiple times:
			 *    this.tsParseModifiers({ modified: node, allowedModifiers: ['public'] });
			 *    this.tsParseModifiers({ modified: node, allowedModifiers: ["abstract", "readonly"] });
			 */
			tsParseModifiers({
				modified,
				allowedModifiers,
				disallowedModifiers,
				stopOnStartOfClassStaticBlock,
				errorTemplate = TypeScriptError.InvalidModifierOnTypeMember
			}: {
				modified: ModifierBase;
				allowedModifiers: readonly TsModifier[];
				disallowedModifiers?: TsModifier[];
				stopOnStartOfClassStaticBlock?: boolean;
				errorTemplate?: any;
			}): Record<string, any> {
				const modifiedMap: Record<string, any> = {};
				const enforceOrder = (
					loc: Position,
					modifier: TsModifier,
					before: TsModifier,
					after: TsModifier
				) => {
					if (modifier === before && modified[after]) {
						this.raise(
							loc.column,
							TypeScriptError.InvalidModifiersOrder({ orderedModifiers: [before, after] })
						);
					}
				};
				const incompatible = (
					loc: Position,
					modifier: TsModifier,
					mod1: TsModifier,
					mod2: TsModifier
				) => {
					if ((modified[mod1] && modifier === mod2) || (modified[mod2] && modifier === mod1)) {
						this.raise(
							loc.column,
							TypeScriptError.IncompatibleModifiers({ modifiers: [mod1, mod2] })
						);
					}
				};

				for (;;) {
					const startLoc = this.startLoc;
					const modifier: TsModifier | undefined | null = this.tsParseModifier(
						allowedModifiers.concat(disallowedModifiers ?? []),
						stopOnStartOfClassStaticBlock
					);

					if (!modifier) break;

					if (tsIsAccessModifier(modifier)) {
						if (modified.accessibility) {
							this.raise(this.start, TypeScriptError.DuplicateAccessibilityModifier());
						} else {
							enforceOrder(startLoc, modifier, modifier, 'override');
							enforceOrder(startLoc, modifier, modifier, 'static');
							enforceOrder(startLoc, modifier, modifier, 'readonly');
							enforceOrder(startLoc, modifier, modifier, 'accessor');

							modifiedMap.accessibility = modifier;
							modified['accessibility'] = modifier;
						}
					} else if (tsIsVarianceAnnotations(modifier)) {
						if (modified[modifier]) {
							this.raise(this.start, TypeScriptError.DuplicateModifier({ modifier }));
						} else {
							enforceOrder(startLoc, modifier, 'in', 'out');

							modifiedMap[modifier] = modifier;
							modified[modifier] = true;
						}
					} else if (tsIsClassAccessor(modifier)) {
						if (modified[modifier]) {
							this.raise(this.start, TypeScriptError.DuplicateModifier({ modifier }));
						} else {
							incompatible(startLoc, modifier, 'accessor', 'readonly');
							modifiedMap[modifier] = modifier;
							modified[modifier] = true;
						}
					} else if (modifier === 'const') {
						if (modified[modifier]) {
							this.raise(this.start, TypeScriptError.DuplicateModifier({ modifier }));
						} else {
							modifiedMap[modifier] = modifier;
							modified[modifier] = true;
						}
					} else {
						if (Object.hasOwnProperty.call(modified, modifier)) {
							this.raise(this.start, TypeScriptError.DuplicateModifier({ modifier }));
						} else {
							enforceOrder(startLoc, modifier, 'static', 'readonly');
							enforceOrder(startLoc, modifier, 'static', 'override');
							enforceOrder(startLoc, modifier, 'override', 'readonly');
							enforceOrder(startLoc, modifier, 'abstract', 'override');

							incompatible(startLoc, modifier, 'declare', 'override');
							incompatible(startLoc, modifier, 'static', 'abstract');

							modifiedMap[modifier] = modifier;
							modified[modifier] = true;
						}
					}

					if (disallowedModifiers?.includes(modifier)) {
						this.raise(this.start, errorTemplate);
					}
				}

				return modifiedMap;
			}

			tsParseInOutModifiers(node: any) {
				this.tsParseModifiers({
					modified: node,
					allowedModifiers: ['in', 'out'],
					disallowedModifiers: [
						'public',
						'private',
						'protected',
						'readonly',
						'declare',
						'abstract',
						'override'
					],
					errorTemplate: TypeScriptError.InvalidModifierOnTypeParameter
				});
			}

			tsParseClassTypeParameterModifiers(node: any) {
				this.tsParseModifiers({
					modified: node,
					allowedModifiers: ['const', 'in', 'out'],
					disallowedModifiers: [
						'public',
						'private',
						'protected',
						'readonly',
						'declare',
						'abstract',
						'override'
					],
					errorTemplate: TypeScriptError.InvalidModifierOnTypeParameter
				});
			}

			// Handle type assertions
			parseMaybeUnary(
				refExpressionErrors?: any,
				sawUnary?: boolean,
				incDec?: boolean,
				forInit?: boolean
			) {
				if (!options?.jsx && this.tsMatchLeftRelational()) {
					return this.tsParseTypeAssertion();
				} else {
					return super.parseMaybeUnary(refExpressionErrors, sawUnary, incDec, forInit);
				}
			}

			tsParseTypeAssertion(): any {
				if (disallowAmbiguousJSXLike) {
					this.raise(this.start, TypeScriptError.ReservedTypeAssertion);
				}

				const result = this.tryParse(() => {
					const node = this.startNode();
					const _const = this.tsTryNextParseConstantContext();
					node.typeAnnotation = _const || this.tsNextThenParseType();
					this.expect(tt.relational);
					node.expression = this.parseMaybeUnary();
					return this.finishNode(node, 'TSTypeAssertion');
				});
				// could also be generics
				if (result.error) {
					return this.tsParseTypeParameters(this.tsParseConstModifier);
				} else {
					return result.node;
				}
			}

			tsParseTypeArguments(inExpression = false): any {
				const node = this.startNode();
				node.params = this.tsInType(() =>
					// Temporarily remove a JSX parsing context, which makes us scan different tokens.
					this.tsInNoContext(() => {
						this.expect(tt.relational);
						return this.tsParseDelimitedList(
							'TypeParametersOrArguments',
							this.tsParseType.bind(this)
						);
					})
				);
				if (node.params.length === 0) {
					this.raise(this.start, TypeScriptError.EmptyTypeArguments);
				}
				if (inExpression && this.curContext() !== tsTokContexts.tc_oTag) {
					this.reScan_lt_gt();
				}
				if (!this.tsMatchRightRelational()) {
					this.unexpected();
				}
				this.exprAllowed = false;
				this.next();
				return this.finishNode(node, 'TSTypeParameterInstantiation');
			}

			tsParseHeritageClause(token: 'extends' | 'implements'): Array<any> {
				const originalStart = this.start;

				const delimitedList = this.tsParseDelimitedList('HeritageClauseElement', () => {
					const node = this.startNode();
					node.expression = this.tsParseEntityName();
					if (this.tsMatchLeftRelational()) {
						node.typeParameters = this.tsParseTypeArguments();
					}

					return this.finishNode(node, 'TSExpressionWithTypeArguments');
				});

				if (!delimitedList.length) {
					this.raise(originalStart, TypeScriptError.EmptyHeritageClauseType({ token }));
				}

				return delimitedList;
			}

			tsParseTypeMemberSemicolon(): void {
				if (!this.eat(tt.comma) && !this.isLineTerminator()) {
					this.expect(tt.semi);
				}
			}

			tsTryParseAndCatch<T extends any | undefined | null>(f: () => T): T | undefined | null {
				const result = this.tryParse(
					(abort) =>
						// @ts-expect-error todo(flow->ts)
						f() || abort()
				);

				if (result.aborted || !result.node) return undefined;
				// @ts-expect-error refine typings
				return result.node;
			}

			tsParseSignatureMember(
				kind: 'TSCallSignatureDeclaration' | 'TSConstructSignatureDeclaration',
				node: Node
			): Node {
				this.tsFillSignature(tt.colon, node);
				this.tsParseTypeMemberSemicolon();
				return this.finishNode(node, kind);
			}

			tsParsePropertyOrMethodSignature(node: any, readonly: boolean): any {
				if (this.eat(tt.question)) node.optional = true;
				const nodeAny: any = node;

				if (this.match(tt.parenL) || this.tsMatchLeftRelational()) {
					if (readonly) {
						this.raise(node.start, TypeScriptError.ReadonlyForMethodSignature);
					}
					const method = nodeAny;
					if (method.kind && this.tsMatchLeftRelational()) {
						this.raise(this.start, TypeScriptError.AccesorCannotHaveTypeParameters);
					}
					this.tsFillSignature(tt.colon, method);
					this.tsParseTypeMemberSemicolon();
					const paramsKey = 'parameters';
					const returnTypeKey = 'typeAnnotation';
					if (method.kind === 'get') {
						if (method[paramsKey].length > 0) {
							this.raise(this.start, "A 'get' accesor must not have any formal parameters.");
							if (this.isThisParam(method[paramsKey][0])) {
								this.raise(this.start, TypeScriptError.AccesorCannotDeclareThisParameter);
							}
						}
					} else if (method.kind === 'set') {
						if (method[paramsKey].length !== 1) {
							this.raise(this.start, "A 'get' accesor must" + ' not have any formal parameters.');
						} else {
							const firstParameter = method[paramsKey][0];
							if (this.isThisParam(firstParameter)) {
								this.raise(this.start, TypeScriptError.AccesorCannotDeclareThisParameter);
							}
							if (firstParameter.type === 'Identifier' && firstParameter.optional) {
								this.raise(this.start, TypeScriptError.SetAccesorCannotHaveOptionalParameter);
							}
							if (firstParameter.type === 'RestElement') {
								this.raise(this.start, TypeScriptError.SetAccesorCannotHaveRestParameter);
							}
						}
						if (method[returnTypeKey]) {
							this.raise(
								method[returnTypeKey].start,
								TypeScriptError.SetAccesorCannotHaveReturnType
							);
						}
					} else {
						method.kind = 'method';
					}
					return this.finishNode(method, 'TSMethodSignature');
				} else {
					const property = nodeAny;
					if (readonly) property.readonly = true;
					const type = this.tsTryParseTypeAnnotation();
					if (type) property.typeAnnotation = type;
					this.tsParseTypeMemberSemicolon();
					return this.finishNode(property, 'TSPropertySignature');
				}
			}

			tsParseTypeMember(): any {
				const node: any = this.startNode();

				if (this.match(tt.parenL) || this.tsMatchLeftRelational()) {
					return this.tsParseSignatureMember('TSCallSignatureDeclaration', node);
				}

				if (this.match(tt._new)) {
					const id = this.startNode();
					this.next();
					if (this.match(tt.parenL) || this.tsMatchLeftRelational()) {
						return this.tsParseSignatureMember('TSConstructSignatureDeclaration', node);
					} else {
						node.key = this.createIdentifier(id, 'new');
						return this.tsParsePropertyOrMethodSignature(node, false);
					}
				}

				this.tsParseModifiers({
					modified: node,
					allowedModifiers: ['readonly'],
					disallowedModifiers: [
						'declare',
						'abstract',
						'private',
						'protected',
						'public',
						'static',
						'override'
					]
				});

				const idx = this.tsTryParseIndexSignature(node);
				if (idx) {
					return idx;
				}
				this.parsePropertyName(node);
				if (
					!node.computed &&
					node.key.type === 'Identifier' &&
					(node.key.name === 'get' || node.key.name === 'set') &&
					this.tsTokenCanFollowModifier()
				) {
					node.kind = node.key.name;

					this.parsePropertyName(node);
				}
				return this.tsParsePropertyOrMethodSignature(node, !!node.readonly);
			}

			tsParseList<T extends Node>(kind: ParsingContext, parseElement: () => T): T[] {
				const result: T[] = [];
				while (!this.tsIsListTerminator(kind)) {
					// Skipping "parseListElement" from the TS source since that's just for error handling.
					result.push(parseElement());
				}
				return result;
			}

			tsParseObjectTypeMembers(): Array<Node> {
				this.expect(tt.braceL);
				const members = this.tsParseList('TypeMembers', this.tsParseTypeMember.bind(this));
				this.expect(tt.braceR);
				return members;
			}

			tsParseInterfaceDeclaration(
				node: any,
				properties: {
					declare?: true;
				} = {}
			): any | undefined | null {
				if (this.hasFollowingLineBreak()) return null;
				this.expectContextual('interface');
				if (properties.declare) node.declare = true;
				if (tokenIsIdentifier(this.type)) {
					node.id = this.parseIdent();
					this.checkLValSimple(node.id, acornScope.BIND_TS_INTERFACE);
					const scope = this.currentScope();
					this.maybeExportDefined(scope, node.id.name);
				} else {
					node.id = null;
					this.raise(this.start, TypeScriptError.MissingInterfaceName);
				}
				node.typeParameters = this.tsTryParseTypeParameters(this.tsParseInOutModifiers.bind(this));
				if (this.eat(tt._extends)) {
					node.extends = this.tsParseHeritageClause('extends');
				}
				const body = this.startNode();
				body.body = this.tsParseInterfaceBody();
				node.body = this.finishNode(body, 'TSInterfaceBody');
				return this.finishNode(node, 'TSInterfaceDeclaration');
			}

			/**
			 * Parse interface body, ensuring the closing brace is read outside of type context
			 * so that decorators following the interface are properly tokenized.
			 */
			tsParseInterfaceBody(): Array<Node> {
				this.expect(tt.braceL);
				const oldInType = this.inType;
				this.inType = true;
				let members = this.tsParseList('TypeMembers', this.tsParseTypeMember.bind(this));
				this.inType = oldInType;
				this.exprAllowedAfterDeclarationBody();
				this.expect(tt.braceR);
				return members;
			}

			/**
			 * An interface, enum or namespace body is delimited by braces, but acorn decides
			 * what a brace means from the token before it, which here is the declaration's
			 * name. That looks like an object literal, so closing the brace leaves the
			 * tokenizer expecting an operator. At this point we are back at statement
			 * position, where a '<' starts a JSX element rather than a comparison, so the
			 * flag has to be corrected before the closing brace is consumed -- consuming it
			 * is what reads the token that the flag applies to.
			 */
			exprAllowedAfterDeclarationBody(): void {
				this.exprAllowed = true;
			}

			tsParseAbstractDeclaration(node: any): any | undefined | null {
				if (this.match(tt._class)) {
					node.abstract = true;
					return this.parseClass(node, true);
				} else if (this.ts_isContextual(tokTypes.interface)) {
					// for invalid abstract interface
					// To avoid
					//   abstract interface
					//   Foo {}
					if (!this.hasFollowingLineBreak()) {
						node.abstract = true;
						return this.tsParseInterfaceDeclaration(node);
					}
				} else {
					this.unexpected(node.start);
				}
			}

			tsIsDeclarationStart(): boolean {
				return tokenIsTSDeclarationStart(this.type);
			}

			tsParseExpressionStatement(node, expr) {
				switch (expr.name) {
					case 'declare': {
						const declaration = this.tsTryParseDeclare(node);
						if (declaration) {
							declaration.declare = true;
							return declaration;
						}
						break;
					}
					case 'global':
						// `global { }` (with no `declare`) may appear inside an ambient module declaration.
						// Would like to use tsParseAmbientExternalModuleDeclaration here, but already ran past "global".
						if (this.match(tt.braceL)) {
							this.enterScope(TS_SCOPE_TS_MODULE);
							const mod = node;
							mod.global = true;
							mod.id = expr;
							mod.body = this.tsParseModuleBlock();

							super.exitScope();
							return this.finishNode(mod, 'TSModuleDeclaration');
						}
						break;

					default:
						return this.tsParseDeclaration(node, expr.name, /* next */ false);
				}
			}

			tsParseModuleReference(): any {
				return this.tsIsExternalModuleReference()
					? this.tsParseExternalModuleReference()
					: this.tsParseEntityName(/* allowReservedWords */ false);
			}

			tsIsExportDefaultSpecifier(): boolean {
				const { type } = this;
				const isAsync = this.isAsyncFunction();
				const isLet = this.isLet();
				if (tokenIsIdentifier(type)) {
					if ((isAsync && !this.containsEsc) || isLet) {
						return false;
					}
					if ((type === tokTypes.type || type === tokTypes.interface) && !this.containsEsc) {
						const ahead = this.lookahead();
						// If we see any variable name other than `from` after `type` keyword,
						// we consider it as flow/typescript type exports
						// note that this approach may fail on some pedantic cases
						// export type from = number
						if (
							(tokenIsIdentifier(ahead.type) && !this.isContextualWithState('from', ahead)) ||
							ahead.type === tt.braceL
						) {
							return false;
						}
					}
				} else if (!this.match(tt._default)) {
					return false;
				}

				const next = this.nextTokenStart();
				const hasFrom = this.isUnparsedContextual(next, 'from');
				if (this.input.charCodeAt(next) === 44 || (tokenIsIdentifier(this.type) && hasFrom)) {
					return true;
				}
				// lookahead again when `export default from` is seen
				if (this.match(tt._default) && hasFrom) {
					const nextAfterFrom = this.input.charCodeAt(this.nextTokenStartSince(next + 4));
					return nextAfterFrom === 34 || nextAfterFrom === 39;
				}
				return false;
			}

			tsInAmbientContext<T>(cb: () => T): T {
				const oldIsAmbientContext = this.isAmbientContext;
				this.isAmbientContext = true;
				try {
					return cb();
				} finally {
					this.isAmbientContext = oldIsAmbientContext;
				}
			}

			tsCheckLineTerminator(next: boolean) {
				if (next) {
					if (this.hasFollowingLineBreak()) return false;
					this.next();
					return true;
				}
				return !this.isLineTerminator();
			}

			tsParseModuleOrNamespaceDeclaration(node: any, nested: boolean = false): any {
				node.id = this.parseIdent();

				if (!nested) {
					this.checkLValSimple(node.id, acornScope.BIND_TS_NAMESPACE);
				}
				if (this.eat(tt.dot)) {
					const inner = this.startNode();
					this.tsParseModuleOrNamespaceDeclaration(inner, true);
					node.body = inner;
				} else {
					this.enterScope(TS_SCOPE_TS_MODULE);

					node.body = this.tsParseModuleBlock();

					super.exitScope();
				}
				return this.finishNode(node, 'TSModuleDeclaration');
			}

			checkLValSimple(expr: any, bindingType: any = acornScope.BIND_NONE, checkClashes?: any) {
				while (
					expr.type === 'TSNonNullExpression' ||
					expr.type === 'TSAsExpression' ||
					expr.type === 'TSSatisfiesExpression' ||
					expr.type === 'TSTypeAssertion'
				) {
					expr = expr.expression;
				}
				return super.checkLValSimple(expr, bindingType, checkClashes);
			}

			isSimpleAssignTarget(expr: any): boolean {
				while (
					expr.type === 'TSNonNullExpression' ||
					expr.type === 'TSAsExpression' ||
					expr.type === 'TSSatisfiesExpression' ||
					expr.type === 'TSTypeAssertion'
				) {
					expr = expr.expression;
				}
				return super.isSimpleAssignTarget(expr);
			}

			tsParseTypeAliasDeclaration(node: any): any {
				node.id = this.parseIdent();
				this.checkLValSimple(node.id, acornScope.BIND_TS_TYPE);
				const scope = this.currentScope();
				this.maybeExportDefined(scope, node.id.name);
				node.typeAnnotation = this.tsInType(() => {
					node.typeParameters = this.tsTryParseTypeParameters(
						this.tsParseInOutModifiers.bind(this)
					);
					this.expect(tt.eq);

					if (this.ts_isContextual(tokTypes.interface) && this.lookahead().type !== tt.dot) {
						const node = this.startNode();
						this.next();
						return this.finishNode(node, 'TSIntrinsicKeyword');
					}

					return this.tsParseType();
				});
				this.semicolon();
				return this.finishNode(node, 'TSTypeAliasDeclaration');
			}

			// Common to tsTryParseDeclare, tsTryParseExportDeclaration, and tsParseExpressionStatement.
			tsParseDeclaration(node: any, value: string, next: boolean): any | undefined | null {
				// no declaration apart from enum can be followed by a line break.
				switch (value) {
					case 'abstract':
						if (
							this.tsCheckLineTerminator(next) &&
							(this.match(tt._class) || tokenIsIdentifier(this.type))
						) {
							return this.tsParseAbstractDeclaration(node);
						}
						break;

					case 'module':
						if (this.tsCheckLineTerminator(next)) {
							if (this.match(tt.string)) {
								return this.tsParseAmbientExternalModuleDeclaration(node);
							} else if (tokenIsIdentifier(this.type)) {
								return this.tsParseModuleOrNamespaceDeclaration(node);
							}
						}
						break;

					case 'namespace':
						if (this.tsCheckLineTerminator(next) && tokenIsIdentifier(this.type)) {
							return this.tsParseModuleOrNamespaceDeclaration(node);
						}
						break;

					case 'type':
						if (this.tsCheckLineTerminator(next) && tokenIsIdentifier(this.type)) {
							return this.tsParseTypeAliasDeclaration(node);
						}
						break;
				}
			}

			// Note: this won't b·e called unless the keyword is allowed in
			// `shouldParseExportDeclaration`.
			tsTryParseExportDeclaration(): any | undefined | null {
				return this.tsParseDeclaration(this.startNode(), this.value, /* next */ true);
			}

			tsParseImportEqualsDeclaration(node: any, isExport?: boolean): Node {
				node.isExport = isExport || false;
				node.id = this.parseIdent();
				super.expect(tt.eq);
				const moduleReference = this.tsParseModuleReference();
				const isExternalModule = moduleReference.type === 'TSExternalModuleReference';
				this.checkLValSimple(
					node.id,
					node.importKind === 'type' || !isExternalModule
						? acornScope.BIND_FLAGS_TS_EXPORT_ONLY
						: acornScope.BIND_LEXICAL
				);
				if (node.importKind === 'type' && moduleReference.type !== 'TSExternalModuleReference') {
					this.raise(moduleReference.start, TypeScriptError.ImportAliasHasImportType);
				}
				node.moduleReference = moduleReference;
				super.semicolon();
				return this.finishNode(node, 'TSImportEqualsDeclaration');
			}

			isExportDefaultSpecifier(): boolean {
				if (this.tsIsDeclarationStart()) return false;

				const { type } = this;
				if (tokenIsIdentifier(type)) {
					if (this.isContextual('async') || this.isContextual('let')) {
						return false;
					}
					if ((type === tokTypes.type || type === tokTypes.interface) && !this.containsEsc) {
						const ahead = this.lookahead();
						// If we see any variable name other than `from` after `type` keyword,
						// we consider it as flow/typescript type exports
						// note that this approach may fail on some pedantic cases
						// export type from = number
						if (
							(tokenIsIdentifier(ahead.type) && !this.isContextualWithState('from', ahead)) ||
							ahead.type === tt.braceL
						) {
							return false;
						}
					}
				} else if (!this.match(tt._default)) {
					return false;
				}

				const next = this.nextTokenStart();
				const hasFrom = this.isUnparsedContextual(next, 'from');
				if (this.input.charCodeAt(next) === 44 || (tokenIsIdentifier(this.type) && hasFrom)) {
					return true;
				}
				// lookahead again when `export default from` is seen
				if (this.match(tt._default) && hasFrom) {
					const nextAfterFrom = this.input.charCodeAt(this.nextTokenStartSince(next + 4));
					return nextAfterFrom === 34 || nextAfterFrom === 39;
				}
				return false;
			}

			parseTemplate({ isTagged = false } = {}) {
				let node = this.startNode();
				this.next();
				node.expressions = [];
				let curElt = this.parseTemplateElement({ isTagged });
				node.quasis = [curElt];
				while (!curElt.tail) {
					if (this.type === tt.eof) this.raise(this.pos, 'Unterminated template literal');
					this.expect(tt.dollarBraceL);
					// NOTE: extend parseTemplateSubstitution
					node.expressions.push(this.inType ? this.tsParseType() : this.parseExpression());
					this.expect(tt.braceR);
					node.quasis.push((curElt = this.parseTemplateElement({ isTagged })));
				}
				this.next();
				return this.finishNode(node, 'TemplateLiteral');
			}

			parseFunction(
				node: any,
				statement?: number,
				allowExpressionBody?: boolean,
				isAsync?: boolean,
				forInit?: boolean
			) {
				this.initFunction(node);
				if (this.ecmaVersion >= 9 || (this.ecmaVersion >= 6 && !isAsync)) {
					if (this.type === tt.star && statement & FUNC_HANGING_STATEMENT) {
						this.unexpected();
					}
					node.generator = this.eat(tt.star);
				}
				if (this.ecmaVersion >= 8) {
					node.async = !!isAsync;
				}
				if (statement & FUNC_STATEMENT) {
					node.id =
						statement & FUNC_NULLABLE_ID && !tokenIsIdentifier(this.type)
							? null
							: this.parseIdent();
				}

				let oldYieldPos = this.yieldPos,
					oldAwaitPos = this.awaitPos,
					oldAwaitIdentPos = this.awaitIdentPos;
				const oldMaybeInArrowParameters = this.maybeInArrowParameters;
				this.maybeInArrowParameters = false;
				this.yieldPos = 0;
				this.awaitPos = 0;
				this.awaitIdentPos = 0;
				this.enterScope(functionFlags(node.async, node.generator));

				if (!(statement & FUNC_STATEMENT)) {
					node.id = tokenIsIdentifier(this.type) ? this.parseIdent() : null;
				}

				this.parseFunctionParams(node);
				const isDeclaration: boolean = (statement & FUNC_STATEMENT) as any;
				this.parseFunctionBody(node, allowExpressionBody, false, forInit, {
					isFunctionDeclaration: isDeclaration
				});

				if (isDeclaration && this.isAmbientContext && node.id) {
					const scope = this.currentScope();
					if (scope.flags & acornScope.SCOPE_TOP) {
						this.declareName(node.id.name, acornScope.BIND_FLAGS_TS_EXPORT_ONLY, node.id.start);
					}
				}

				this.yieldPos = oldYieldPos;
				this.awaitPos = oldAwaitPos;
				this.awaitIdentPos = oldAwaitIdentPos;

				if (statement & FUNC_STATEMENT && node.id && !(statement & FUNC_HANGING_STATEMENT)) {
					// If it is a regular function declaration in sloppy mode, then it is
					// subject to Annex B semantics (BIND_FUNCTION). Otherwise, the binding
					// mode depends on properties of the current scope (see
					// treatFunctionsAsVar).

					if (node.body) {
						this.checkLValSimple(
							node.id,
							this.strict || node.generator || node.async
								? this.treatFunctionsAsVar
									? acornScope.BIND_VAR
									: acornScope.BIND_LEXICAL
								: acornScope.BIND_FUNCTION
						);
					} else {
						this.checkLValSimple(node.id, acornScope.BIND_NONE);
					}
				}

				this.maybeInArrowParameters = oldMaybeInArrowParameters;
				return this.finishNode(node, isDeclaration ? 'FunctionDeclaration' : 'FunctionExpression');
			}

			parseFunctionBody(
				node: any,
				isArrowFunction: boolean = false,
				isMethod: boolean = false,
				forInit: boolean = false,
				tsConfig?: {
					isFunctionDeclaration?: boolean;
					isClassMethod?: boolean;
				}
			) {
				if (this.match(tt.colon)) {
					node.returnType = this.tsParseTypeOrTypePredicateAnnotation(tt.colon);
				}

				const bodilessType = tsConfig?.isFunctionDeclaration
					? 'TSDeclareFunction'
					: tsConfig?.isClassMethod
						? 'TSDeclareMethod'
						: undefined;

				if (bodilessType && !this.match(tt.braceL) && this.isLineTerminator()) {
					this.exitScope();
					return this.finishNode(node, bodilessType);
				}
				if (bodilessType === 'TSDeclareFunction' && this.isAmbientContext) {
					this.raise(node.start, TypeScriptError.DeclareFunctionHasImplementation);
					if ((node as any).declare) {
						super.parseFunctionBody(node, isArrowFunction, isMethod, false);
						return this.finishNode(node, bodilessType);
					}
				}
				super.parseFunctionBody(node, isArrowFunction, isMethod, forInit);
				return node;
			}

			parseNew() {
				if (this.containsEsc) this.raiseRecoverable(this.start, 'Escape sequence in keyword new');
				let node = this.startNode();
				let meta = this.parseIdent(true);
				if (this.ecmaVersion >= 6 && this.eat(tt.dot)) {
					node.meta = meta;
					let containsEsc = this.containsEsc;

					node.property = this.parseIdent(true);
					if (node.property.name !== 'target')
						this.raiseRecoverable(
							node.property.start,
							"The only valid meta property for new is 'new.target'"
						);
					if (containsEsc)
						this.raiseRecoverable(node.start, "'new.target' must not contain escaped characters");
					if (!this['allowNewDotTarget'])
						this.raiseRecoverable(
							node.start,
							"'new.target' can only be used in functions and class static block"
						);
					return this.finishNode(node, 'MetaProperty');
				}
				let startPos = this.start,
					startLoc = this.startLoc,
					isImport = this.type === tt._import;
				node.callee = this.parseSubscripts(this.parseExprAtom(), startPos, startLoc, true, false);
				if (isImport && node.callee.type === 'ImportExpression') {
					this.raise(startPos, 'Cannot use new with import()');
				}
				// ---start parseNewCallee extension
				const { callee } = node;
				if (callee.type === 'TSInstantiationExpression' && !callee.extra?.parenthesized) {
					node.typeArguments = callee.typeArguments;
					node.callee = callee.expression;
				}
				// ---end
				if (this.eat(tt.parenL))
					node.arguments = this.parseExprList(tt.parenR, this.ecmaVersion >= 8, false);
				else node.arguments = [];
				return this.finishNode(node, 'NewExpression');
			}

			parseExprOp(
				left: any,
				leftStartPos: number,
				leftStartLoc: Position,
				minPrec: number,
				forInit: boolean
			): any {
				if ((tt._in as any).binop > minPrec && !this.hasPrecedingLineBreak()) {
					let nodeType;

					if (this.isContextual('as')) {
						nodeType = 'TSAsExpression';
					}

					if (this.isContextual('satisfies')) {
						nodeType = 'TSSatisfiesExpression';
					}

					if (nodeType) {
						const node = this.startNodeAt(leftStartPos, leftStartLoc);
						node.expression = left;
						const _const = this.tsTryNextParseConstantContext();
						if (_const) {
							node.typeAnnotation = _const;
						} else {
							node.typeAnnotation = this.tsNextThenParseType();
						}
						this.finishNode(node, nodeType);
						// rescan `<`, `>` because they were scanned when this.state.inType was true
						this.reScan_lt_gt();
						// acorn parses `**` inside `parseMaybeUnary`, so a `**` following an
						// as/satisfies expression is never consumed by the base `parseExprOp`.
						// Handle it here so `0 as number ** 1` parses as `(0 as number) ** 1`.
						if (this.type === tt.starstar) {
							this.next();
							const right = this.parseMaybeUnary(null, false, false, forInit);
							const exponent = this.buildBinary(
								leftStartPos,
								leftStartLoc,
								node,
								right,
								'**',
								false
							);
							return this.parseExprOp(exponent, leftStartPos, leftStartLoc, minPrec, forInit);
						}
						return this.parseExprOp(node, leftStartPos, leftStartLoc, minPrec, forInit);
					}
				}
				return super.parseExprOp(left, leftStartPos, leftStartLoc, minPrec, forInit);
			}

			parseImportSpecifiers() {
				let nodes = [],
					first = true;
				if (acornTypeScript.tokenIsIdentifier(this.type)) {
					nodes.push(this.parseImportDefaultSpecifier());
					if (!this.eat(tt.comma)) return nodes;
				}
				if (this.type === tt.star) {
					nodes.push(this.parseImportNamespaceSpecifier());
					return nodes;
				}
				this.expect(tt.braceL);
				while (!this.eat(tt.braceR)) {
					if (!first) {
						this.expect(tt.comma);
						if (this.afterTrailingComma(tt.braceR)) break;
					} else first = false;

					nodes.push(this.parseImportSpecifier());
				}
				return nodes;
			}

			/**
			 * @param {Node} node this may be ImportDeclaration |
			 * TsImportEqualsDeclaration
			 * @returns AnyImport
			 * */
			parseImport(node: any) {
				let enterHead = this.lookahead();
				node.importKind = 'value';
				this.importOrExportOuterKind = 'value';
				if (tokenIsIdentifier(enterHead.type) || this.match(tt.star) || this.match(tt.braceL)) {
					let ahead = this.lookahead(2);
					const aheadIsFrom = this.isContextualWithState('from', ahead);
					let aheadIsBindingNamedFrom = false;
					if (aheadIsFrom) {
						const afterAhead = this.lookahead(3);
						aheadIsBindingNamedFrom =
							this.isContextualWithState('from', afterAhead) || afterAhead.type === tt.eq;
					}
					if (
						// import type, { a } from "b";
						ahead.type !== tt.comma &&
						// import type from "a";
						(!aheadIsFrom || aheadIsBindingNamedFrom) &&
						// import type = require("a");
						ahead.type !== tt.eq &&
						this.ts_eatContextualWithState('type', 1, enterHead)
					) {
						this.importOrExportOuterKind = 'type';
						node.importKind = 'type';
						enterHead = this.lookahead();
						ahead = this.lookahead(2);
					}

					if (tokenIsIdentifier(enterHead.type) && ahead.type === tt.eq) {
						this.next();
						const importNode = this.tsParseImportEqualsDeclaration(node);
						this.importOrExportOuterKind = 'value';
						return importNode;
					}
				}

				// parse import start
				this.next();
				// `import defer * as ns from '...'` — the deferred-evaluation phase modifier.
				// Only the namespace form takes it, so a default import named `defer` (which
				// is followed by `from` or a comma, never `*`) stays untouched.
				if (
					node.importKind === 'value' &&
					this.type === tt.name &&
					this.value === 'defer' &&
					!this.containsEsc &&
					this.lookahead().type === tt.star
				) {
					node.phase = 'defer';
					this.next();
				}
				// import '...'
				if (this.type === tt.string) {
					node.specifiers = [];
					node.source = this.parseExprAtom();
				} else {
					node.specifiers = this.parseImportSpecifiers();
					this.expectContextual('from');
					node.source = this.type === tt.string ? this.parseExprAtom() : this.unexpected();
				}
				// import assertions
				this.parseMaybeImportAttributes(node);

				this.semicolon();
				this.finishNode(node, 'ImportDeclaration');
				// end

				this.importOrExportOuterKind = 'value';
				/*:: invariant(importNode.type !== "TSImportEqualsDeclaration") */

				// `import type` can only be used on imports with named imports or with a
				// default import - but not both
				if (
					node.importKind === 'type' &&
					node.specifiers.length > 1 &&
					node.specifiers[0].type === 'ImportDefaultSpecifier'
				) {
					this.raise(node.start, TypeScriptError.TypeImportCannotSpecifyDefaultAndNamed);
				}

				return node;
			}

			parseExportDefaultDeclaration() {
				// ---start ts extension
				if (this.isAbstractClass()) {
					const cls = this.startNode();
					this.next(); // Skip "abstract"
					cls.abstract = true;
					// A default export needs no class name: `export default abstract class {}`.
					return this.parseClass(cls, 'nullableID');
				}

				// export default interface allowed in:
				// https://github.com/Microsoft/TypeScript/pull/16040
				if (this.match(tokTypes.interface)) {
					const result = this.tsParseInterfaceDeclaration(this.startNode());
					if (result) return result;
				}
				// ---end
				return super.parseExportDefaultDeclaration();
			}

			parseExportAllDeclaration(node, exports) {
				if (this.ecmaVersion >= 11) {
					if (this.eatContextual('as')) {
						node.exported = this.parseModuleExportName();
						this.checkExport(exports, node.exported, this.lastTokStart);
					} else {
						node.exported = null;
					}
				}
				this.expectContextual('from');
				if (this.type !== tt.string) this.unexpected();
				node.source = this.parseExprAtom();

				this.parseMaybeImportAttributes(node);

				this.semicolon();
				return this.finishNode(node, 'ExportAllDeclaration');
			}

			parseExport(node: any, exports: any): any {
				let enterHead = this.lookahead();
				if (this.ts_eatWithState(tt._import, 2, enterHead)) {
					if (this.ts_isContextual(tokTypes.type) && this.lookaheadCharCode() !== 61) {
						node.importKind = 'type';
						this.importOrExportOuterKind = 'type';
						this.next(); // eat "type"
					} else {
						node.importKind = 'value';
						this.importOrExportOuterKind = 'value';
					}
					const exportEqualsNode = this.tsParseImportEqualsDeclaration(node, /* isExport */ true);
					this.importOrExportOuterKind = undefined;
					return exportEqualsNode;
				} else if (this.ts_eatWithState(tt.eq, 2, enterHead)) {
					// `export = x;`
					const assign = node;
					assign.expression = this.parseExpression();
					this.semicolon();
					this.importOrExportOuterKind = undefined;
					return this.finishNode(assign, 'TSExportAssignment');
				} else if (this.ts_eatContextualWithState('as', 2, enterHead)) {
					// `export as namespace A;`
					const decl = node;
					// See `parseNamespaceExportDeclaration` in TypeScript's own parser
					this.expectContextual('namespace');
					decl.id = this.parseIdent();
					this.semicolon();
					this.importOrExportOuterKind = undefined;
					return this.finishNode(decl, 'TSNamespaceExportDeclaration');
				} else {
					const lookahead2 = this.lookahead(2).type;

					// Ideally we can just say "ok this is a type export of some kind"
					// but that doesn't work for shouldParseExportStatement() below
					// which wants to handle the `export type Foo = ...` case
					if (
						this.ts_isContextualWithState(enterHead, tokTypes.type) &&
						(lookahead2 === tt.braceL || // export type { ... }
							lookahead2 === tt.star) // export type *
					) {
						this.next();
						this.importOrExportOuterKind = 'type';
						node.exportKind = 'type';
					} else {
						this.importOrExportOuterKind = 'value';
						node.exportKind = 'value';
					}

					// start parse export
					this.next();
					// export * from '...'
					if (this.eat(tt.star)) {
						return this.parseExportAllDeclaration(node, exports);
					}
					if (this.eat(tt._default)) {
						// export default ...
						this.checkExport(exports, 'default', this.lastTokStart);
						node.declaration = this.parseExportDefaultDeclaration();
						return this.finishNode(node, 'ExportDefaultDeclaration');
					}
					// export var|const|let|function|class ...
					if (this.shouldParseExportStatement()) {
						node.declaration = this.parseExportDeclaration(node);
						if (node.declaration.type === 'VariableDeclaration')
							this.checkVariableExport(exports, node.declaration.declarations);
						else this.checkExport(exports, node.declaration.id, node.declaration.id.start);
						node.specifiers = [];
						node.source = null;
					} else {
						// export { x, y as z } [from '...']
						node.declaration = null;
						node.specifiers = this.parseExportSpecifiers(exports);
						if (this.eatContextual('from')) {
							if (this.type !== tt.string) this.unexpected();
							node.source = this.parseExprAtom();

							this.parseMaybeImportAttributes(node);
						} else {
							for (let spec of node.specifiers) {
								// check for keywords used as local names
								this.checkUnreserved(spec.local);
								// check if export is defined
								this.checkLocalExport(spec.local);

								if (spec.local.type === 'Literal') {
									this.raise(
										spec.local.start,
										'A string literal cannot be used as an exported binding without `from`.'
									);
								}
							}

							node.source = null;
						}
						this.semicolon();
					}
					return this.finishNode(node, 'ExportNamedDeclaration');
					// end
				}
			}

			checkExport(exports, name, _) {
				if (!exports) {
					return;
				}
				if (typeof name !== 'string') {
					name = name.type === 'Identifier' ? name.name : name.value;
				}
				// we won't check export in ts file
				// if (Object.hasOwnProperty.call(exports, name)) {
				//   this.raiseRecoverable(pos, "Duplicate export '" + name + "'");
				// }
				exports[name] = true;
			}

			parseMaybeDefault(
				startPos?: number | null,
				startLoc?: Position | null,
				left?: any | null
			): any {
				const node = super.parseMaybeDefault(startPos, startLoc, left);
				if (
					node.type === 'AssignmentPattern' &&
					node.typeAnnotation &&
					node.right.start < node.typeAnnotation.start
				) {
					this.raise(node.typeAnnotation.start, TypeScriptError.TypeAnnotationAfterAssign);
				}

				return node;
			}

			typeCastToParameter(node: any): any {
				node.expression.typeAnnotation = node.typeAnnotation;
				this.resetEndLocation(
					node.expression,
					node.typeAnnotation.end,
					node.typeAnnotation.loc?.end
				);
				return node.expression;
			}

			toAssignableList(exprList: any[] | null, isBinding: boolean): any {
				if (!exprList) exprList = [];

				for (let i = 0; i < exprList.length; i++) {
					const expr = exprList[i];

					if (expr?.type === 'TSTypeCastExpression') {
						exprList[i] = this.typeCastToParameter(expr);
					}
				}
				return super.toAssignableList(exprList, isBinding);
			}

			reportReservedArrowTypeParam(node: any) {
				// In TSX, `<T,>`, `<T extends U>`, and `<T = U>` all disambiguate a
				// generic arrow from a JSX tag; only a bare `<T>` is reserved.
				if (
					node.params.length === 1 &&
					!node.extra?.trailingComma &&
					!node.params[0]?.constraint &&
					!node.params[0]?.default &&
					disallowAmbiguousJSXLike
				) {
					this.raise(node.start, TypeScriptError.ReservedArrowTypeParam);
				}
			}

			parseExprAtom(
				refDestructuringErrors?: DestructuringErrors,
				forInit?: boolean,
				forNew?: boolean
			) {
				if (this.type === tokTypes.jsxText) {
					return this.jsx_parseText();
				} else if (this.type === tokTypes.jsxTagStart) {
					return this.jsx_parseElement();
				} else if (this.type === tokTypes.at) {
					this.parseDecorators();
					// A decorated class in expression position may still carry the abstract
					// modifier, as in `export default @dec abstract class C {}`. Acorn's class
					// expression parsing knows nothing about "abstract", so handle it here.
					if (this.isAbstractClass()) {
						const cls = this.startNode();
						this.next(); // Skip "abstract"
						cls.abstract = true;
						return this.parseClass(cls, false);
					}
					return this.parseExprAtom(refDestructuringErrors, forInit, forNew);
				} else if (tokenIsIdentifier(this.type)) {
					let canBeArrow = this.potentialArrowAt === this.start;
					let startPos = this.start,
						startLoc = this.startLoc,
						containsEsc = this.containsEsc;
					let id = this.parseIdent(false);
					if (
						this.ecmaVersion >= 8 &&
						!containsEsc &&
						id.name === 'async' &&
						!this.canInsertSemicolon() &&
						this.eat(tt._function)
					) {
						this.overrideContext(tokContexts.f_expr);
						return this.parseFunction(
							this.startNodeAt(startPos, startLoc),
							0,
							false,
							true,
							forInit
						);
					}
					if (canBeArrow && !this.canInsertSemicolon()) {
						if (this.eat(tt.arrow))
							return this.parseArrowExpression(
								this.startNodeAt(startPos, startLoc),
								[id],
								false,
								forInit
							);
						if (
							this.ecmaVersion >= 8 &&
							id.name === 'async' &&
							tokenIsIdentifier(this.type) &&
							// Only commit to an async arrow when `=>` can follow, so that
							// `async as T` and `async satisfies T` stay expressions. `of` keeps
							// acorn's handling, which rejects `for (async of ...)`.
							(this.lookaheadCharCode() === 61 || this.value === 'of') &&
							!containsEsc &&
							(!this.potentialArrowInForAwait || this.value !== 'of' || this.containsEsc)
						) {
							id = this.parseIdent(false);
							if (this.canInsertSemicolon() || !this.eat(tt.arrow)) this.unexpected();
							return this.parseArrowExpression(
								this.startNodeAt(startPos, startLoc),
								[id],
								true,
								forInit
							);
						}
					}
					return id;
				} else {
					return super.parseExprAtom(refDestructuringErrors, forInit, forNew);
				}
			}

			parseExprAtomDefault() {
				if (tokenIsIdentifier(this.type)) {
					const canBeArrow = this['potentialArrowAt'] === this.start;
					const containsEsc = this.containsEsc;
					const id = this.parseIdent();
					if (!containsEsc && id.name === 'async' && !this.canInsertSemicolon()) {
						const { type } = this;
						if (type === tt._function) {
							this.next();
							return this.parseFunction(this.startNodeAtNode(id), undefined, true, true);
						} else if (tokenIsIdentifier(type)) {
							// If the next token begins with "=", commit to parsing an async
							// arrow function. (Peeking ahead for "=" lets us avoid a more
							// expensive full-token lookahead on this common path.)
							if (this.lookaheadCharCode() === 61) {
								// although `id` is not used in async arrow unary function,
								// we don't need to reset `async`'s trailing comments because
								// it will be attached to the upcoming async arrow binding identifier
								const paramId = this.parseIdent(false);
								if (this.canInsertSemicolon() || !this.eat(tt.arrow)) this.unexpected();

								return this.parseArrowExpression(this.startNodeAtNode(id), [paramId], true);
							} else {
								return id;
							}
						}
					}

					if (canBeArrow && this.match(tt.arrow) && !this.canInsertSemicolon()) {
						this.next();
						return this.parseArrowExpression(this.startNodeAtNode(id), [id], false);
					}

					return id;
				} else {
					this.unexpected();
				}
			}

			parseIdentNode() {
				let node = this.startNode();
				if (
					tokenIsKeywordOrIdentifier(this.type) &&
					// Taken from super-class method
					!(
						(this.type.keyword === 'class' || this.type.keyword === 'function') &&
						(this.lastTokEnd !== this.lastTokStart + 1 ||
							this.input.charCodeAt(this.lastTokStart) !== 46)
					)
				) {
					node.name = this.value;
				} else {
					return super.parseIdentNode();
				}

				return node;
			}

			parseVarStatement(node, kind, allowMissingInitializer: boolean = false) {
				const { isAmbientContext } = this;

				// ---start origin parseVarStatement
				this.next();
				super.parseVar(node, false, kind, allowMissingInitializer || isAmbientContext);
				this.semicolon();
				const declaration = this.finishNode(node, 'VariableDeclaration');
				// ---end

				if (!isAmbientContext) return declaration;
				for (const { id, init } of declaration.declarations) {
					// Empty initializer is the easy case that we want.
					if (!init) continue;

					// var and let aren't ever allowed initializers.
					//
					// If a const declaration has no type annotation and is initiailized to
					// a string literal, numeric literal, or enum reference, then it is
					// allowed. In an ideal world, we'd check whether init was *actually* an
					// enum reference, but we allow anything that "could be" a literal enum
					// in `isPossiblyLiteralEnum` since we don't have all the information
					// that the typescript compiler has.
					if (kind !== 'const' || !!id.typeAnnotation) {
						this.raise(init.start, TypeScriptError.InitializerNotAllowedInAmbientContext);
					} else if (
						init.type !== 'Literal' &&
						(init.type !== 'TemplateLiteral' || init.expressions.length > 0) &&
						!isAmbientNumericUnaryExpression(init) &&
						!isPossiblyLiteralEnum(init)
					) {
						this.raise(
							init.start,
							TypeScriptError.ConstInitiailizerMustBeStringOrNumericLiteralOrLiteralEnumReference
						);
					}
				}

				return declaration;
			}

			parseStatement(context: any, topLevel?: any, exports?: any) {
				if (this.match(tokTypes.at)) {
					this.parseDecorators(true);
				}

				if (this.match(tt._const) && this.isLookaheadContextual('enum')) {
					const node = this.startNode();
					this.expect(tt._const); // eat 'const'
					return this.tsParseEnumDeclaration(node, { const: true });
				}

				if (this.ts_isContextual(tokTypes.enum)) {
					return this.tsParseEnumDeclaration(this.startNode());
				}

				if (this.ts_isContextual(tokTypes.interface)) {
					const result = this.tsParseInterfaceDeclaration(this.startNode());
					if (result) return result;
				}
				// Contextual keywords with custom token types (`type`, `declare`, ...) are
				// valid labels, but acorn only recognises `tt.name` as a label start.
				if (
					this.type !== tt.name &&
					tokenIsIdentifier(this.type) &&
					this.lookaheadCharCode() === 58
				) {
					this.type = tt.name;
				}
				return super.parseStatement(context, topLevel, exports);
			}

			parseBreakContinueStatement(node: any, keyword: string) {
				const isBreak = keyword === 'break';
				this.next();
				if (this.eat(tt.semi) || (this as any).insertSemicolon()) {
					node.label = null;
				} else if (!tokenIsIdentifier(this.type)) {
					this.unexpected();
				} else {
					// Acorn only accepts `tt.name` here, but contextual keywords such as
					// `type` have custom token types and are valid labels.
					this.type = tt.name;
					node.label = this.parseIdent();
					this.semicolon();
				}

				let i = 0;
				for (; i < this.labels.length; ++i) {
					const lab = this.labels[i];
					if (node.label == null || lab.name === node.label.name) {
						if (lab.kind != null && (isBreak || lab.kind === 'loop')) break;
						if (node.label && isBreak) break;
					}
				}
				if (i === this.labels.length) this.raise(node.start, 'Unsyntactic ' + keyword);
				return this.finishNode(node, isBreak ? 'BreakStatement' : 'ContinueStatement');
			}

			// NOTE: unused function
			parseAccessModifier(): Accessibility | undefined | null {
				return this.tsParseModifier(['public', 'protected', 'private']);
			}

			parsePostMemberNameModifiers(methodOrProp: any): void {
				const optional = this.eat(tt.question);
				if (optional) methodOrProp.optional = true;

				if ((methodOrProp as any).readonly && this.match(tt.parenL)) {
					this.raise(methodOrProp.start, TypeScriptError.ClassMethodHasReadonly);
				}

				if ((methodOrProp as any).declare && this.match(tt.parenL)) {
					this.raise(methodOrProp.start, TypeScriptError.ClassMethodHasDeclare);
				}
			}

			// Note: The reason we do this in `parseExpressionStatement` and not `parseStatement`
			// is that e.g. `type()` is valid JS, so we must try parsing that first.
			// If it's really a type, we will parse `type` as the statement, and can correct it here
			// by parsing the rest.
			parseExpressionStatement(node, expr) {
				const decl =
					expr.type === 'Identifier' ? this.tsParseExpressionStatement(node, expr) : undefined;
				return decl || super.parseExpressionStatement(node, expr);
			}

			shouldParseExportStatement(): boolean {
				if (this.tsIsDeclarationStart()) return true;

				if (this.match(tokTypes.at)) {
					return true;
				}

				return super.shouldParseExportStatement();
			}

			parseConditional(
				expr: any,
				startPos: number,
				startLoc: Position,
				forInit?: boolean,
				// @ts-ignore
				refDestructuringErrors?: any
			): any {
				if (this.eat(tt.question)) {
					let node = this.startNodeAt(startPos, startLoc);
					node.test = expr;
					node.consequent = this.parseConditionalConsequent();
					this.expect(tt.colon);
					node.alternate = this.parseMaybeAssign(forInit);
					return this.finishNode(node, 'ConditionalExpression');
				}
				return expr;
			}

			// `a ? (b) : c => d`: only read `(b): c => d` as an arrow if a `:` follows,
			// as TypeScript does.
			parseConditionalConsequent(): any {
				if (!this.mayStartArrow()) return this.parseMaybeAssign();
				const start = this.start;
				if (!this.conditionalConsequentNotArrowAt.has(start)) {
					const result = this.tryParse((abort) => {
						const consequent = this.parseMaybeAssign();
						if (!this.match(tt.colon)) abort();
						return consequent;
					});
					if (result.node) return result.node;
					this.conditionalConsequentNotArrowAt.add(start);
				}
				const oldNoArrowReturnTypeAt = this.noArrowReturnTypeAt;
				this.noArrowReturnTypeAt = start;
				try {
					return this.parseMaybeAssign();
				} finally {
					this.noArrowReturnTypeAt = oldNoArrowReturnTypeAt;
				}
			}

			// `(`, `async` or `ident =>`
			mayStartArrow(): boolean {
				if (this.type === tt.parenL) return true;
				if (this.type !== tt.name) return false;
				if (this.isContextual('async')) return true;
				return this.input.startsWith('=>', this.nextTokenStart());
			}

			parseMaybeConditional(forInit, refDestructuringErrors) {
				let startPos = this.start,
					startLoc = this.startLoc;
				let expr = this.parseExprOps(forInit, refDestructuringErrors);
				if (this.checkExpressionErrors(refDestructuringErrors)) return expr;
				// todo parseConditional ts support
				if (!this.maybeInArrowParameters || !this.match(tt.question)) {
					return this.parseConditional(expr, startPos, startLoc, forInit, refDestructuringErrors);
				}

				const result = this.tryParse(() =>
					this.parseConditional(expr, startPos, startLoc, forInit, refDestructuringErrors)
				);

				if (!result.node) {
					if (result.error) {
						/*:: invariant(refExpressionErrors != null) */
						this.setOptionalParametersError(refDestructuringErrors, result.error);
					}

					return expr;
				}

				return result.node;
			}

			parseParenItem(node: any) {
				const startPos = this.start;
				const startLoc = this.startLoc;
				node = super.parseParenItem(node);
				if (this.eat(tt.question)) {
					node.optional = true;
					// Include questionmark in location of node
					// Don't use this.finishNode() as otherwise we might process comments twice and
					// include already consumed parens
					this.resetEndLocation(node);
				}

				if (this.match(tt.colon)) {
					const typeCastNode = this.startNodeAt(startPos, startLoc);
					typeCastNode.expression = node;
					typeCastNode.typeAnnotation = this.tsParseTypeAnnotation();

					return this.finishNode(typeCastNode, 'TSTypeCastExpression');
				}

				return node;
			}

			parseExportDeclaration(node: any): any | undefined | null {
				if (!this.isAmbientContext && this.ts_isContextual(tokTypes.declare)) {
					return this.tsInAmbientContext(() => this.parseExportDeclaration(node));
				}

				// Store original location/position
				const startPos = this.start;
				const startLoc = this.startLoc;

				const isDeclare = this.eatContextual('declare');

				if (
					isDeclare &&
					(this.ts_isContextual(tokTypes.declare) || !this.shouldParseExportStatement())
				) {
					this.raise(this.start, TypeScriptError.ExpectedAmbientAfterExportDeclare);
				}

				const isIdentifier = tokenIsIdentifier(this.type);
				const declaration =
					(isIdentifier && this.tsTryParseExportDeclaration()) || this.parseStatement(null);

				if (!declaration) return null;

				if (
					declaration.type === 'TSInterfaceDeclaration' ||
					declaration.type === 'TSTypeAliasDeclaration' ||
					isDeclare
				) {
					node.exportKind = 'type';
				}

				if (isDeclare) {
					// Reset location to include `declare` in range
					this.resetStartLocation(declaration, startPos, startLoc);

					declaration.declare = true;
				}

				return declaration;
			}

			parseClassId(node: any, isStatement: boolean | 'nullableID'): void {
				// `implements` is reserved, so where the name is optional (a class expression
				// or `export default class`) it starts the heritage clause instead.
				if (isStatement !== true && this.isContextual('implements')) {
					node.id = null;
					return;
				}
				// A `declare class` is erased, so its name merges with a function or variable of
				// the same name instead of conflicting, which is what TypeScript does. Nothing
				// is emitted, so no runtime rule is at stake. An ordinary class still conflicts:
				// `class C {} function C() {}` is a duplicate binding that engines reject.
				//
				// TypeScript's contextual keywords are ordinary identifiers too, and acorn
				// accepts them as class names on its own. This plugin gives them their own
				// token types though, and acorn's parseClassId only recognises tt.name, so
				// `class type {}` and friends have to be bound here instead.
				if (isStatement && this.isAmbientContext && tokenIsIdentifier(this.type)) {
					node.id = this.parseIdent();
					this.checkLValSimple(node.id, acornScope.BIND_FLAGS_TS_EXPORT_ONLY);
				} else if (this.type !== tt.name && tokenIsIdentifier(this.type)) {
					node.id = this.parseIdent();
					if (isStatement) this.checkLValSimple(node.id, acornScope.BIND_LEXICAL);
				} else {
					super.parseClassId(node, isStatement);
				}
				const typeParameters = this.tsTryParseTypeParameters(
					this.tsParseClassTypeParameterModifiers.bind(this)
				);
				if (typeParameters) node.typeParameters = typeParameters;
			}

			parseClassPropertyAnnotation(node: any): void {
				if (!node.optional) {
					if (this.value === '!' && this.eat(tt.prefix)) {
						node.definite = true;
					} else if (this.eat(tt.question)) {
						node.optional = true;
					}
				}

				const type = this.tsTryParseTypeAnnotation();
				if (type) node.typeAnnotation = type;
			}

			parseClassField(field) {
				const isPrivate: boolean = field.key.type === 'PrivateIdentifier';
				if (isPrivate) {
					if (field.abstract) {
						this.raise(field.start, TypeScriptError.PrivateElementHasAbstract);
					}

					if (field.accessibility) {
						this.raise(
							field.start,
							TypeScriptError.PrivateElementHasAccessibility({
								modifier: field.accessibility
							})
						);
					}

					this.parseClassPropertyAnnotation(field);
				} else {
					this.parseClassPropertyAnnotation(field);

					if (
						this.isAmbientContext &&
						!(field.readonly && !field.typeAnnotation) &&
						this.match(tt.eq)
					) {
						this.raise(this.start, TypeScriptError.DeclareClassFieldHasInitializer);
					}
					if (field.abstract && this.match(tt.eq)) {
						const { key } = field;
						this.raise(
							this.start,
							TypeScriptError.AbstractPropertyHasInitializer({
								propertyName:
									key.type === 'Identifier' && !field.computed
										? key.name
										: `[${this.input.slice(key.start, key.end)}]`
							})
						);
					}
				}
				return super.parseClassField(field);
			}

			parseClassMethod(method, isGenerator, isAsync, allowsDirectSuper) {
				const isConstructor = method.kind === 'constructor';
				const isPrivate: boolean = method.key.type === 'PrivateIdentifier';

				const typeParameters = this.tsTryParseTypeParameters(this.tsParseConstModifier);
				// start typescript parse class method
				if (isPrivate) {
					if (typeParameters) method.typeParameters = typeParameters;

					if (method.accessibility) {
						this.raise(
							method.start,
							TypeScriptError.PrivateMethodsHasAccessibility({
								modifier: method.accessibility
							})
						);
					}
				} else {
					if (typeParameters && isConstructor) {
						this.raise(typeParameters.start, TypeScriptError.ConstructorHasTypeParameters);
					}
				}

				const { declare = false, kind } = method;

				if (declare && (kind === 'get' || kind === 'set')) {
					this.raise(method.start, TypeScriptError.DeclareAccessor({ kind }));
				}
				if (typeParameters) method.typeParameters = typeParameters;
				// end

				// Check key and flags
				const key = method.key;
				if (method.kind === 'constructor') {
					if (isGenerator) this.raise(key.start, "Constructor can't be a generator");
					if (isAsync) this.raise(key.start, "Constructor can't be an async method");
				} else if (method.static && checkKeyName(method, 'prototype')) {
					this.raise(key.start, 'Classes may not have a static property named prototype');
				}

				// Parse value
				const value = (method.value = this.parseMethod(
					isGenerator,
					isAsync,
					allowsDirectSuper,
					true,
					method
				));

				// Check value
				if (method.kind === 'get' && value['params'].length !== 0)
					this.raiseRecoverable(value.start, 'getter should have no params');
				if (method.kind === 'set' && value['params'].length !== 1)
					this.raiseRecoverable(value.start, 'setter should have exactly one param');
				if (method.kind === 'set' && value['params'][0].type === 'RestElement')
					this.raiseRecoverable(value['params'][0].start, 'Setter cannot use rest params');

				return this.finishNode(method, 'MethodDefinition');
			}

			isClassMethod() {
				return this.match(tt.relational);
			}

			parseClassElement(constructorAllowsSuper) {
				if (this.eat(tt.semi)) return null;

				let node = this.startNode();
				let keyName = '';
				let isGenerator = false;
				let isAsync = false;
				let kind = 'method';
				let isStatic = false;
				// todo parseClassMember
				// --- start parseClassMember extension
				const modifiers = [
					'declare',
					'private',
					'public',
					'protected',
					'accessor',
					'override',
					'abstract',
					'readonly',
					'static'
				] as const;
				const modifierMap = this.tsParseModifiers({
					modified: node,
					allowedModifiers: modifiers,
					disallowedModifiers: ['in', 'out'],
					stopOnStartOfClassStaticBlock: true,
					errorTemplate: TypeScriptError.InvalidModifierOnTypeParameterPositions
				});
				isStatic = Boolean(modifierMap.static);
				const callParseClassMemberWithIsStatic = () => {
					if (this.tsIsStartOfStaticBlocks()) {
						this.next(); // eat "static"
						this.next(); // eat "{"
						if (this.tsHasSomeModifiers(node, modifiers)) {
							this.raise(this.start, TypeScriptError.StaticBlockCannotHaveModifier);
						}
						if (this.ecmaVersion >= 13) {
							super.parseClassStaticBlock(node);
							return node;
						}
					} else {
						// todo parseClassMemberWithIsStatic
						// --- start ts extension
						const idx = this.tsTryParseIndexSignature(node);
						if (idx) {
							if ((node as any).abstract) {
								this.raise(node.start, TypeScriptError.IndexSignatureHasAbstract);
							}
							if ((node as any).accessibility) {
								this.raise(
									node.start,
									TypeScriptError.IndexSignatureHasAccessibility({
										modifier: (node as any).accessibility
									})
								);
							}
							if ((node as any).declare) {
								this.raise(node.start, TypeScriptError.IndexSignatureHasDeclare);
							}
							if ((node as any).override) {
								this.raise(node.start, TypeScriptError.IndexSignatureHasOverride);
							}

							return idx;
						}

						if (!this.inAbstractClass && (node as any).abstract) {
							this.raise(node.start, TypeScriptError.NonAbstractClassHasAbstractMethod);
						}

						if ((node as any).override) {
							if (!constructorAllowsSuper) {
								this.raise(node.start, TypeScriptError.OverrideNotInSubClass);
							}
						}
						// --- start

						node.static = isStatic;
						if (isStatic) {
							if (!(this.isClassElementNameStart() || this.type === tt.star)) {
								keyName = 'static';
							}
						}
						if (!keyName && this.ecmaVersion >= 8 && this.eatContextual('async')) {
							if (
								(this.isClassElementNameStart() || this.type === tt.star) &&
								!this.canInsertSemicolon()
							) {
								isAsync = true;
							} else {
								keyName = 'async';
							}
						}

						if (!keyName && (this.ecmaVersion >= 9 || !isAsync) && this.eat(tt.star)) {
							isGenerator = true;
						}
						if (!keyName && !isAsync && !isGenerator) {
							const lastValue = this.value;
							if (this.eatContextual('get') || this.eatContextual('set')) {
								if (this.isClassElementNameStart()) {
									kind = lastValue;
								} else {
									keyName = lastValue;
								}
							}
						}

						// Parse element name
						if (keyName) {
							// 'async', 'get', 'set', or 'static' were not a keyword contextually.
							// The last token is any of those. Make it the element name.
							node.computed = false;
							node.key = this.startNodeAt(this.lastTokStart, this.lastTokStartLoc);
							node.key.name = keyName;
							this.finishNode(node.key, 'Identifier');
						} else {
							this.parseClassElementName(node);
						}

						this.parsePostMemberNameModifiers(node);

						// Parse element value
						if (
							this.isClassMethod() ||
							this.ecmaVersion < 13 ||
							this.type === tt.parenL ||
							kind !== 'method' ||
							isGenerator ||
							isAsync
						) {
							const isConstructor = !node.static && checkKeyName(node, 'constructor');
							const allowsDirectSuper = isConstructor && constructorAllowsSuper;
							// Couldn't move this check into the 'parseClassMethod' method for backward compatibility.
							if (isConstructor && kind !== 'method')
								this.raise(node.key.start, "Constructor can't have get/set modifier");
							node.kind = isConstructor ? 'constructor' : kind;
							this.parseClassMethod(node, isGenerator, isAsync, allowsDirectSuper);
						} else {
							this.parseClassField(node);
						}

						return node;
					}
				};
				if (node.declare) {
					this.tsInAmbientContext(callParseClassMemberWithIsStatic);
				} else {
					callParseClassMemberWithIsStatic();
				}
				// --- end
				return node;
			}

			isClassElementNameStart() {
				if (this.tsIsIdentifier()) {
					return true;
				}

				return super.isClassElementNameStart();
			}

			parseClassSuper(node: any): void {
				super.parseClassSuper(node);
				// handle `extends f<<T>
				if (node.superClass && (this.tsMatchLeftRelational() || this.match(tt.bitShift))) {
					node.superTypeParameters = this.tsParseTypeArgumentsInExpression();
				}
				if (this.eatContextual('implements')) {
					node.implements = this.tsParseHeritageClause('implements');
				}
			}

			parseFunctionParams(node: any): void {
				const typeParameters = this.tsTryParseTypeParameters(this.tsParseConstModifier);
				if (typeParameters) node.typeParameters = typeParameters;
				super.parseFunctionParams(node);
			}

			// `let x: number;`
			parseVarId(decl: any, kind: 'var' | 'let' | 'const'): void {
				super.parseVarId(decl, kind);
				if (
					decl.id.type === 'Identifier' &&
					!this.hasPrecedingLineBreak() &&
					this.value === '!' &&
					this.eat(tt.prefix)
				) {
					decl.definite = true;
				}

				const type = this.tsTryParseTypeAnnotation();
				if (type) {
					decl.id.typeAnnotation = type;
					this.resetEndLocation(decl.id); // set end position to end of type
				}
			}

			// parse the return type of an async arrow function - let foo = (async (): number => {});
			parseArrowExpression(node: any, params: any[], isAsync: boolean, forInit?: boolean): any {
				if (this.match(tt.colon)) {
					node.returnType = this.tsParseTypeAnnotation();
				}

				// origin parseArrowExpression
				let oldYieldPos = this.yieldPos,
					oldAwaitPos = this.awaitPos,
					oldAwaitIdentPos = this.awaitIdentPos;

				this.enterScope(functionFlags(isAsync, false) | acornScope.SCOPE_ARROW);
				this.initFunction(node);
				const oldMaybeInArrowParameters = this.maybeInArrowParameters;
				if (this.ecmaVersion >= 8) node.async = !!isAsync;

				this.yieldPos = 0;
				this.awaitPos = 0;
				this.awaitIdentPos = 0;

				this.maybeInArrowParameters = true;
				node.params = this.toAssignableList(params, true);
				this.maybeInArrowParameters = false;
				// The restriction carries into the body: `a ? (x) => (y) : T => z`
				const oldNoArrowReturnTypeAt = this.noArrowReturnTypeAt;
				if (node.start === oldNoArrowReturnTypeAt) this.noArrowReturnTypeAt = this.start;
				try {
					this.parseFunctionBody(node, true, false, forInit);
				} finally {
					this.noArrowReturnTypeAt = oldNoArrowReturnTypeAt;
				}

				this.yieldPos = oldYieldPos;
				this.awaitPos = oldAwaitPos;
				this.awaitIdentPos = oldAwaitIdentPos;
				this.maybeInArrowParameters = oldMaybeInArrowParameters;
				return this.finishNode(node, 'ArrowFunctionExpression');
				// end
			}

			parseYield(forInit?: boolean): any {
				if (!this.yieldPos) this.yieldPos = this.start;

				const node = this.startNode();
				this.next();
				const startsTypeScriptExpression = this.tsMatchLeftRelational();
				const hasArgument =
					!this.match(tt.semi) &&
					!this.canInsertSemicolon() &&
					(this.match(tt.star) || this.type.startsExpr || startsTypeScriptExpression);
				if (!hasArgument) {
					node.delegate = false;
					node.argument = null;
					return this.finishNode(node, 'YieldExpression');
				}

				node.delegate = this.eat(tt.star);
				node.argument = this.parseMaybeAssign(forInit);
				return this.finishNode(node, 'YieldExpression');
			}

			parseMaybeAssignOrigin(
				forInit?: any,
				refDestructuringErrors?: any | null,
				afterLeftParse?: any
			): any {
				if (this.isContextual('yield')) {
					if (this.inGenerator) return this.parseYield(forInit);
					// The tokenizer will assume an expression is allowed after
					// `yield`, but this isn't that kind of yield
					else this.exprAllowed = false;
				}

				let ownDestructuringErrors = false,
					oldParenAssign = -1,
					oldTrailingComma = -1,
					oldDoubleProto = -1;
				if (refDestructuringErrors) {
					oldParenAssign = refDestructuringErrors.parenthesizedAssign;
					oldTrailingComma = refDestructuringErrors.trailingComma;
					oldDoubleProto = refDestructuringErrors.doubleProto;
					refDestructuringErrors.parenthesizedAssign = refDestructuringErrors.trailingComma = -1;
				} else {
					refDestructuringErrors = new DestructuringErrors();
					ownDestructuringErrors = true;
				}

				let startPos = this.start,
					startLoc = this.startLoc;
				if (this.type === tt.parenL || tokenIsIdentifier(this.type)) {
					this.potentialArrowAt = this.start;
					this.potentialArrowInForAwait = forInit === 'await';
				}
				let left = this.parseMaybeConditional(forInit, refDestructuringErrors);
				if (afterLeftParse) left = afterLeftParse.call(this, left, startPos, startLoc);
				if (this.type.isAssign) {
					let node = this.startNodeAt(startPos, startLoc);
					node.operator = this.value;
					if (this.type === tt.eq)
						left = this.toAssignable(left, true, refDestructuringErrors, true);
					if (!ownDestructuringErrors) {
						refDestructuringErrors.parenthesizedAssign =
							refDestructuringErrors.trailingComma =
							refDestructuringErrors.doubleProto =
								-1;
					}
					if (refDestructuringErrors.shorthandAssign >= left.start)
						refDestructuringErrors.shorthandAssign = -1; // reset because shorthand default was used correctly

					// Only check validity when we're not possibly inside an arrow function, as the AST
					// will have e.g. an ObjectExpression, not an ObjectPattern at this point (the conversion happens later)
					if (!this.maybeInArrowParameters) {
						if (this.type === tt.eq) this.checkLValPattern(left);
						else this.checkLValSimple(left);
					}

					node.left = left;
					this.next();
					node.right = this.parseMaybeAssign(forInit);
					if (oldDoubleProto > -1) refDestructuringErrors.doubleProto = oldDoubleProto;
					return this.finishNode(node, 'AssignmentExpression');
				} else {
					if (ownDestructuringErrors) this.checkExpressionErrors(refDestructuringErrors, true);
				}
				if (oldParenAssign > -1) refDestructuringErrors.parenthesizedAssign = oldParenAssign;
				if (oldTrailingComma > -1) refDestructuringErrors.trailingComma = oldTrailingComma;
				return left;
			}

			parseMaybeAssign(
				forInit?: boolean,
				refExpressionErrors?: any | null,
				afterLeftParse?: any
			): any {
				// Note: When the JSX plugin is on, type assertions (`<T> x`) aren't valid syntax.

				let jsx;
				let typeCast;

				if (options?.jsx && (this.matchJsx('jsxTagStart') || this.tsMatchLeftRelational())) {
					// Prefer to parse JSX if possible. But may be an arrow fn.
					jsx = this.tryParse(() => {
						if (this.tsMatchLeftRelational()) {
							this.pos = this.start;
							this.exprAllowed = true;
							this.nextToken();
						}

						return this.parseMaybeAssignOrigin(forInit, refExpressionErrors, afterLeftParse);
					});

					/*:: invariant(!jsx.aborted) */
					/*:: invariant(jsx.node != null) */
					if (!jsx.error) return jsx.node;

					// Remove `tc.j_expr` or `tc.j_oTag` from context added
					// by parsing `jsxTagStart` to stop the JSX plugin from
					// messing with the tokens
					const context = this.context;
					const currentContext = context[context.length - 1];
					const lastCurrentContext = context[context.length - 2];
					if (
						currentContext === acornTypeScript.tokContexts.tc_oTag &&
						lastCurrentContext === acornTypeScript.tokContexts.tc_expr
					) {
						this.parseEffects.pop(context);
						this.parseEffects.pop(context);
					} else if (
						currentContext === acornTypeScript.tokContexts.tc_oTag ||
						currentContext === acornTypeScript.tokContexts.tc_expr
					) {
						this.parseEffects.pop(context);
					}
				}

				if (!jsx?.error && !this.tsMatchLeftRelational()) {
					return this.parseMaybeAssignOrigin(forInit, refExpressionErrors, afterLeftParse);
				}

				// Either way, we're looking at a '<': tt.jsxTagStart or relational.
				let typeParameters: any | undefined | null;
				const arrow = this.tryParse((abort) => {
					// This is similar to TypeScript's `tryParseParenthesizedArrowFunctionExpression`.
					typeParameters = this.tsParseTypeParameters(this.tsParseConstModifier);

					const expr = this.parseMaybeAssignOrigin(forInit, refExpressionErrors, afterLeftParse);

					if (expr.type !== 'ArrowFunctionExpression' || expr.extra?.parenthesized) {
						abort();
					}

					// Correct TypeScript code should have at least 1 type parameter, but don't crash on bad code.
					if (typeParameters?.params.length !== 0) {
						this.resetStartLocationFromNode(expr, typeParameters);
					}
					expr.typeParameters = typeParameters;

					return expr;
				});

				/*:: invariant(arrow.node != null) */
				if (!arrow.error && !arrow.aborted) {
					// This error is reported outside of the this.tryParse call so that
					// in case of <T>(x) => 2, we don't consider <T>(x) as a type assertion
					// because of this error.
					if (typeParameters) this.reportReservedArrowTypeParam(typeParameters);
					return (arrow as any).node;
				}

				if (!jsx) {
					// Try parsing a type cast instead of an arrow function.
					// This will never happen outside of JSX.
					// (Because in JSX the '<' should be a jsxTagStart and not a relational.

					// this will always be true
					// assert(!this.hasPlugin('jsx'))
					assert(true);

					// This will start with a type assertion (via parseMaybeUnary).
					// But don't directly call `this.tsParseTypeAssertion` because we want to handle any binary after it.
					typeCast = this.tryParse(() =>
						this.parseMaybeAssignOrigin(forInit, refExpressionErrors, afterLeftParse)
					);
					/*:: invariant(!typeCast.aborted) */
					/*:: invariant(typeCast.node != null) */
					if (!typeCast.error) return typeCast.node;
				}

				// Every branch failed. Replay the events of the one whose error is reported
				// so consumers see the tokens leading up to it, and nothing beyond.
				if (jsx?.thrown) {
					this.selectTryParseResult(jsx);
					throw jsx.error;
				}
				if (arrow.thrown) {
					this.selectTryParseResult(arrow);
					throw arrow.error;
				}
				if (typeCast?.thrown) {
					this.selectTryParseResult(typeCast);
					throw typeCast.error;
				}

				throw jsx?.error || arrow.error || typeCast?.error;
			}

			parseAssignableListItem(allowModifiers: boolean | undefined | null) {
				const decorators = [];
				while (this.match(tokTypes.at)) {
					decorators.push(this.parseDecorator());
				}

				// Store original location/position to include modifiers in range
				const startPos = this.start;
				const startLoc = this.startLoc;
				let accessibility: any;
				let readonly = false;
				let override = false;
				if (allowModifiers !== undefined) {
					const modified: ModifierBase = {};
					this.tsParseModifiers({
						modified,
						allowedModifiers: ['public', 'private', 'protected', 'override', 'readonly']
					});
					accessibility = modified.accessibility;
					override = modified.override;
					readonly = modified.readonly;
					if (allowModifiers === false && (accessibility || readonly || override)) {
						this.raise(startLoc.column, TypeScriptError.UnexpectedParameterModifier);
					}
				}

				const left = this.parseMaybeDefault(startPos, startLoc);
				this.parseBindingListItem(left);
				const elt = this.parseMaybeDefault(left['start'], left['loc'].start, left);
				if (decorators.length) {
					elt.decorators = decorators;
				}
				if (accessibility || readonly || override) {
					const pp = this.startNodeAt(startPos, startLoc);
					if (accessibility) pp.accessibility = accessibility;
					if (readonly) pp.readonly = readonly;
					if (override) pp.override = override;
					if (elt.type !== 'Identifier' && elt.type !== 'AssignmentPattern') {
						this.raise(pp.start, TypeScriptError.UnsupportedParameterPropertyKind);
					}
					pp.parameter = elt as any;
					return this.finishNode(pp, 'TSParameterProperty');
				}
				return elt;
			} // AssignmentPattern

			isSimpleParamList(params: any[]): boolean {
				return params.every((param) => {
					const binding = param?.type === 'TSParameterProperty' ? param.parameter : param;
					return binding?.type === 'Identifier';
				});
			}

			checkLValInnerPattern(expr, bindingType = acornScope.BIND_NONE, checkClashes) {
				switch (expr.type) {
					case 'TSParameterProperty':
						this.checkLValInnerPattern(expr.parameter, bindingType, checkClashes);
						break;
					default: {
						super.checkLValInnerPattern(expr, bindingType, checkClashes);
						break;
					}
				}
			}

			// Allow type annotations inside of a parameter list.
			parseBindingListItem(param: any) {
				if (this.eat(tt.question)) {
					(param as any).optional = true;
				}
				const type = this.tsTryParseTypeAnnotation();
				if (type) param.typeAnnotation = type;
				this.resetEndLocation(param);
				return param;
			}

			isAssignable(node: any, isBinding?: boolean): boolean {
				switch (node.type) {
					case 'TSTypeCastExpression':
						return this.isAssignable(node.expression, isBinding);
					case 'TSParameterProperty':
						return true;
					case 'Identifier':
					case 'ObjectPattern':
					case 'ArrayPattern':
					case 'AssignmentPattern':
					case 'RestElement':
						return true;
					case 'ObjectExpression': {
						const last = node.properties.length - 1;
						return node.properties.every((prop, i) => {
							return (
								prop.type !== 'ObjectMethod' &&
								(i === last || prop.type !== 'SpreadElement') &&
								this.isAssignable(prop)
							);
						});
					}
					case 'Property':
					case 'ObjectProperty':
						return this.isAssignable(node.value);
					case 'SpreadElement':
						return this.isAssignable(node.argument);
					case 'ArrayExpression':
						return (node as any).elements.every(
							(element) => element === null || this.isAssignable(element)
						);
					case 'AssignmentExpression':
						return node.operator === '=';
					case 'ParenthesizedExpression':
						return this.isAssignable(node.expression);
					case 'MemberExpression':
					case 'OptionalMemberExpression':
						return !isBinding;
					default:
						return false;
				}
			}

			toAssignable(
				node: any,
				isBinding: boolean = false,
				refDestructuringErrors = new DestructuringErrors(),
				preserveTypeScriptWrapper: boolean = false
			): any {
				switch (node.type) {
					case 'ParenthesizedExpression':
						return this.toAssignableParenthesizedExpression(
							node,
							isBinding,
							refDestructuringErrors,
							preserveTypeScriptWrapper
						);
					case 'TSAsExpression':
					case 'TSSatisfiesExpression':
					case 'TSNonNullExpression':
					case 'TSTypeAssertion':
						if (isBinding) {
							// todo do nothing here
							// this.expressionScope.recordArrowParemeterBindingError(
							//   TypeScriptError.UnexpectedTypeCastInParameter,
							//   { at: node }
							// )
						} else {
							this.raise(node.start, TypeScriptError.UnexpectedTypeCastInParameter);
						}
						const expression = this.toAssignable(
							node.expression,
							isBinding,
							refDestructuringErrors,
							preserveTypeScriptWrapper
						);
						if (preserveTypeScriptWrapper) {
							node.expression = expression;
							return node;
						}
						return expression;
					case 'MemberExpression':
						// we just break member expression check here
						break;
					case 'AssignmentExpression':
						if (!isBinding && node.left.type === 'TSTypeCastExpression') {
							node.left = this.typeCastToParameter(node.left);
						}
						return super.toAssignable(node, isBinding, refDestructuringErrors);
					case 'TSTypeCastExpression': {
						return this.typeCastToParameter(node);
					}
					default:
						return super.toAssignable(node, isBinding, refDestructuringErrors);
				}
				return node;
			}

			toAssignableParenthesizedExpression(
				node: any,
				isBinding: boolean,
				refDestructuringErrors: DestructuringErrors,
				preserveTypeScriptWrapper: boolean = false
			): any {
				switch (node.expression.type) {
					case 'TSAsExpression':
					case 'TSSatisfiesExpression':
					case 'TSNonNullExpression':
					case 'TSTypeAssertion':
					case 'ParenthesizedExpression':
						const expression = this.toAssignable(
							node.expression,
							isBinding,
							refDestructuringErrors,
							preserveTypeScriptWrapper
						);
						if (preserveTypeScriptWrapper) {
							node.expression = expression;
							return node;
						}
						return expression;
					default:
						return super.toAssignable(node, isBinding, refDestructuringErrors);
				}
			}

			parseBindingAtom(): any {
				switch (this.type) {
					case tt._this:
						// "this" may be the name of a parameter, so allow it.
						return this.parseIdent(/* liberal */ true);
					default:
						return super.parseBindingAtom();
				}
			}

			shouldParseArrow(exprList?: any, parenStart?: number) {
				let shouldParseArrowRes: boolean;

				if (this.match(tt.colon)) {
					shouldParseArrowRes =
						parenStart !== this.noArrowReturnTypeAt &&
						exprList.every((expr) => this.isAssignable(expr, true));
				} else {
					shouldParseArrowRes = !this.canInsertSemicolon();
				}

				if (shouldParseArrowRes) {
					if (this.match(tt.colon)) {
						const result = this.tryParse((abort) => {
							const returnType = this.tsParseTypeOrTypePredicateAnnotation(tt.colon);
							if (this.canInsertSemicolon() || !this.match(tt.arrow)) abort();
							return returnType;
						});

						if (result.aborted) {
							this.shouldParseArrowReturnType = undefined;
							return false;
						}

						if (!result.thrown) {
							this.shouldParseArrowReturnType = result.node;
						}
					}
					if (!this.match(tt.arrow)) {
						// this will be useless if it's not arrow token here
						this.shouldParseArrowReturnType = undefined;
						return false;
					}

					return true;
				}

				this.shouldParseArrowReturnType = undefined;
				return shouldParseArrowRes;
			}

			parseParenArrowList(startPos, startLoc, exprList, forInit) {
				const node = this.startNodeAt(startPos, startLoc);
				node.returnType = this.shouldParseArrowReturnType;
				this.shouldParseArrowReturnType = undefined;
				return this.parseArrowExpression(node, exprList, false, forInit);
			}

			parseParenAndDistinguishExpression(canBeArrow, forInit) {
				let startPos = this.start,
					startLoc = this.startLoc,
					val,
					allowTrailingComma = this.ecmaVersion >= 8;
				if (this.ecmaVersion >= 6) {
					const oldMaybeInArrowParameters = this.maybeInArrowParameters;
					this.maybeInArrowParameters = true;
					this.next();
					let innerStartPos = this.start,
						innerStartLoc = this.startLoc;
					let exprList = [],
						first = true,
						lastIsComma = false;
					let refDestructuringErrors = new DestructuringErrors(),
						oldYieldPos = this.yieldPos,
						oldAwaitPos = this.awaitPos,
						spreadStart;
					this.yieldPos = 0;
					this.awaitPos = 0;
					// Do not save awaitIdentPos to allow checking awaits nested in parameters
					while (this.type !== tt.parenR) {
						first ? (first = false) : this.expect(tt.comma);
						if (allowTrailingComma && this.afterTrailingComma(tt.parenR, true)) {
							lastIsComma = true;
							break;
						} else if (this.type === tt.ellipsis) {
							spreadStart = this.start;
							exprList.push(this.parseParenItem(this.parseRestBinding()));
							if (this.type === tt.comma) {
								this.raise(this.start, 'Comma is not permitted after the rest element');
							}
							break;
						} else {
							exprList.push(
								this.parseMaybeAssign(false, refDestructuringErrors, this.parseParenItem)
							);
						}
					}
					let innerEndPos = this.lastTokEnd,
						innerEndLoc = this.lastTokEndLoc;
					this.expect(tt.parenR);
					this.maybeInArrowParameters = oldMaybeInArrowParameters;
					if (canBeArrow && this.shouldParseArrow(exprList, startPos) && this.eat(tt.arrow)) {
						this.checkPatternErrors(refDestructuringErrors, false);
						this.checkYieldAwaitInDefaultParams();
						this.yieldPos = oldYieldPos;
						this.awaitPos = oldAwaitPos;
						return this.parseParenArrowList(startPos, startLoc, exprList, forInit);
					}
					if (!exprList.length || lastIsComma) this.unexpected(this.lastTokStart);
					if (spreadStart) this.unexpected(spreadStart);
					this.checkExpressionErrors(refDestructuringErrors, true);
					this.yieldPos = oldYieldPos || this.yieldPos;
					this.awaitPos = oldAwaitPos || this.awaitPos;
					if (exprList.length > 1) {
						val = this.startNodeAt(innerStartPos, innerStartLoc);
						val.expressions = exprList;
						this.finishNodeAt(val, 'SequenceExpression', innerEndPos, innerEndLoc);
					} else {
						val = exprList[0];
					}
				} else {
					val = this.parseParenExpression();
				}

				if (this.options.preserveParens) {
					let par = this.startNodeAt(startPos, startLoc);
					par.expression = val;
					return this.finishNode(par, 'ParenthesizedExpression');
				} else {
					return val;
				}
			}

			parseTaggedTemplateExpression(
				base: any,
				startPos: number,
				startLoc: Position,
				optionalChainMember: boolean
			): any {
				const node = this.startNodeAt(startPos, startLoc);
				node.tag = base;
				node.quasi = this.parseTemplate({ isTagged: true });
				if (optionalChainMember) {
					this.raise(
						startPos,
						'Tagged Template Literals are not allowed' + ' in' + ' optionalChain.'
					);
				}
				return this.finishNode(node, 'TaggedTemplateExpression');
			}

			shouldParseAsyncArrow(startPos?: number): boolean {
				if (this.match(tt.colon)) {
					if (startPos === this.noArrowReturnTypeAt) return false;
					const result = this.tryParse((abort) => {
						const returnType = this.tsParseTypeOrTypePredicateAnnotation(tt.colon);
						if (this.canInsertSemicolon() || !this.match(tt.arrow)) abort();
						return returnType;
					});

					if (result.aborted) {
						this.shouldParseAsyncArrowReturnType = undefined;
						return false;
					}
					if (!result.thrown) {
						this.shouldParseAsyncArrowReturnType = result.node;
						return !this.canInsertSemicolon() && this.eat(tt.arrow);
					}
				} else {
					return !this.canInsertSemicolon() && this.eat(tt.arrow);
				}
			}

			parseSubscriptAsyncArrow(startPos, startLoc, exprList, forInit) {
				const arrN = this.startNodeAt(startPos, startLoc);
				arrN.returnType = this.shouldParseAsyncArrowReturnType;
				this.shouldParseAsyncArrowReturnType = undefined;

				return this.parseArrowExpression(arrN, exprList, true, forInit);
			}

			parseExprList(
				close: TokenType,
				allowTrailingComma?: any,
				allowEmpty?: any,
				refDestructuringErrors?: any
			) {
				let elts = [],
					first = true;
				while (!this.eat(close)) {
					if (!first) {
						this.expect(tt.comma);
						if (allowTrailingComma && this.afterTrailingComma(close)) break;
					} else first = false;

					let elt;
					if (allowEmpty && this.type === tt.comma) elt = null;
					else if (this.type === tt.ellipsis) {
						elt = this.parseSpread(refDestructuringErrors);
						if (this.maybeInArrowParameters && this.match(tt.colon)) {
							elt.typeAnnotation = this.tsParseTypeAnnotation();
						}
						if (
							refDestructuringErrors &&
							this.type === tt.comma &&
							refDestructuringErrors.trailingComma < 0
						)
							refDestructuringErrors.trailingComma = this.start;
					} else {
						elt = this.parseMaybeAssign(false, refDestructuringErrors, this.parseParenItem);
					}
					elts.push(elt);
				}
				return elts;
			}

			parseMaybeDecoratorArguments(expr: any): any {
				const typeArguments =
					this.tsMatchLeftRelational() || this.match(tt.bitShift)
						? this.tsParseTypeArgumentsInExpression()
						: undefined;

				if (this.eat(tt.parenL)) {
					const node = this.startNodeAtNode(expr);
					node.callee = expr;
					node.arguments = this.parseExprList(tt.parenR, false);
					if (typeArguments) node.typeArguments = typeArguments;
					return this.finishNode(node, 'CallExpression');
				}

				if (typeArguments) {
					const node = this.startNodeAtNode(expr);
					node.expression = expr;
					node.typeArguments = typeArguments;
					return this.finishNode(node, 'TSInstantiationExpression');
				}

				return expr;
			}

			parseSubscript(base, startPos, startLoc, noCalls, maybeAsyncArrow, optionalChained, forInit) {
				let _optionalChained = optionalChained;
				// --- start extend parseSubscript
				if (
					!this.hasPrecedingLineBreak() &&
					// NODE: replace bang
					this.value === '!' &&
					this.match(tt.prefix)
				) {
					// When ! is consumed as a postfix operator (non-null assertion),
					// disallow JSX tag forming after. e.g. When parsing `p! < n.p!`
					// `<n.p` can not be a start of JSX tag
					this.exprAllowed = false;
					this.next();

					const nonNullExpression = this.startNodeAt(startPos, startLoc);
					nonNullExpression.expression = base;
					base = this.finishNode(nonNullExpression, 'TSNonNullExpression');
					return base;
				}

				let isOptionalCall = false;
				if (this.match(tt.questionDot) && this.lookaheadCharCode() === 60) {
					if (noCalls) {
						// NODE: we don't need to change state's stop to false.
						// state.stop = true
						return base;
					}
					base.optional = true;
					_optionalChained = isOptionalCall = true;
					this.next();
				}

				// handles 'f<<T>'
				if (this.tsMatchLeftRelational() || this.match(tt.bitShift)) {
					let missingParenErrorLoc;
					// tsTryParseAndCatch is expensive, so avoid if not necessary.
					// There are number of things we are going to "maybe" parse, like type arguments on
					// tagged template expressions. If any of them fail, walk it back and continue.
					const result = this.tsTryParseAndCatch(() => {
						if (!noCalls && this.atPossibleAsyncArrow(base)) {
							// Almost certainly this is a generic async function `async <T>() => ...
							// But it might be a call with a type argument `async<T>();`
							const asyncArrowFn = this.tsTryParseGenericAsyncArrowFunction(
								startPos,
								startLoc,
								forInit
							);
							if (asyncArrowFn) {
								base = asyncArrowFn;
								return base;
							}
						}
						const typeArguments = this.tsParseTypeArgumentsInExpression();
						if (!typeArguments) return base;
						if (isOptionalCall && !this.match(tt.parenL)) {
							missingParenErrorLoc = this.curPosition();
							return base;
						}
						if (tokenIsTemplate(this.type) || this.type === tt.backQuote) {
							const result = this.parseTaggedTemplateExpression(
								base,
								startPos,
								startLoc,
								_optionalChained
							);
							result.typeArguments = typeArguments;
							return result;
						}

						if (!noCalls && this.eat(tt.parenL)) {
							let refDestructuringErrors = new DestructuringErrors();

							const node = this.startNodeAt(startPos, startLoc);
							node.callee = base;
							// possibleAsync always false here, because we would have handled it above.
							node.arguments = this.parseExprList(
								tt.parenR,
								this.ecmaVersion >= 8,
								false,
								refDestructuringErrors
							);
							// Handles invalid case: `f<T>(a:b)`
							this.tsCheckForInvalidTypeCasts(node.arguments);
							node.typeArguments = typeArguments;
							if (_optionalChained) {
								node.optional = isOptionalCall;
							}
							this.checkExpressionErrors(refDestructuringErrors, true);
							base = this.finishNode(node, 'CallExpression');
							return base;
						}
						const tokenType = this.type;
						if (
							// a<b>>c is not (a<b>)>c, but a<(b>>c)
							this.tsMatchRightRelational() ||
							// a<b>>>c is not (a<b>)>>c, but a<(b>>>c)
							tokenType === tt.bitShift ||
							// a<b>c is (a<b)>c
							(tokenType !== tt.parenL &&
								tokenCanStartExpression(tokenType) &&
								!this.hasPrecedingLineBreak())
						) {
							// Bail out.
							return;
						}
						const node = this.startNodeAt(startPos, startLoc);
						node.expression = base;
						node.typeArguments = typeArguments;
						return this.finishNode(node, 'TSInstantiationExpression');
					});
					if (missingParenErrorLoc) {
						this.unexpected(missingParenErrorLoc);
					}
					if (result) {
						if (
							result.type === 'TSInstantiationExpression' &&
							(this.match(tt.dot) ||
								(this.match(tt.questionDot) && this.lookaheadCharCode() !== 40))
						) {
							this.raise(
								this.start,
								TypeScriptError.InvalidPropertyAccessAfterInstantiationExpression
							);
						}
						base = result;
						return base;
					}
				}
				// --- end
				let optionalSupported = this.ecmaVersion >= 11;
				let optional = optionalSupported && this.eat(tt.questionDot);
				if (noCalls && optional)
					this.raise(
						this.lastTokStart,
						'Optional chaining cannot appear in the callee of new expressions'
					);
				let computed = this.eat(tt.bracketL);
				if (
					computed ||
					(optional && this.type !== tt.parenL && this.type !== tt.backQuote) ||
					this.eat(tt.dot)
				) {
					let node = this.startNodeAt(startPos, startLoc);
					node.object = base;
					if (computed) {
						node.property = this.parseExpression();
						this.expect(tt.bracketR);
					} else if (this.type === tt.privateId && base.type !== 'Super') {
						node.property = this.parsePrivateIdent();
					} else {
						node.property = this.parseIdent(this.options.allowReserved !== 'never');
					}
					node.computed = !!computed;
					if (optionalSupported) {
						node.optional = optional;
					}
					base = this.finishNode(node, 'MemberExpression');
				} else if (!noCalls && this.eat(tt.parenL)) {
					const oldMaybeInArrowParameters = this.maybeInArrowParameters;
					this.maybeInArrowParameters = true;
					let refDestructuringErrors = new DestructuringErrors(),
						oldYieldPos = this.yieldPos,
						oldAwaitPos = this.awaitPos,
						oldAwaitIdentPos = this.awaitIdentPos;
					this.yieldPos = 0;
					this.awaitPos = 0;
					this.awaitIdentPos = 0;
					let exprList = this.parseExprList(
						tt.parenR,
						this.ecmaVersion >= 8,
						false,
						refDestructuringErrors
					);
					if (maybeAsyncArrow && !optional && this.shouldParseAsyncArrow(startPos)) {
						this.checkPatternErrors(refDestructuringErrors, false);
						this.checkYieldAwaitInDefaultParams();
						if (this.awaitIdentPos > 0)
							this.raise(
								this.awaitIdentPos,
								"Cannot use 'await' as identifier inside an async function"
							);
						this.yieldPos = oldYieldPos;
						this.awaitPos = oldAwaitPos;
						this.awaitIdentPos = oldAwaitIdentPos;
						base = this.parseSubscriptAsyncArrow(startPos, startLoc, exprList, forInit);
					} else {
						this.checkExpressionErrors(refDestructuringErrors, true);
						this.yieldPos = oldYieldPos || this.yieldPos;
						this.awaitPos = oldAwaitPos || this.awaitPos;
						this.awaitIdentPos = oldAwaitIdentPos || this.awaitIdentPos;

						let node = this.startNodeAt(startPos, startLoc);
						node.callee = base;
						node.arguments = exprList;
						if (optionalSupported) {
							node.optional = optional;
						}
						base = this.finishNode(node, 'CallExpression');
					}

					this.maybeInArrowParameters = oldMaybeInArrowParameters;
				} else if (this.type === tt.backQuote) {
					// NOTE: change to _optionalChained
					if (optional || _optionalChained) {
						this.raise(
							this.start,
							'Optional chaining cannot appear in the tag of tagged template expressions'
						);
					}

					let node = this.startNodeAt(startPos, startLoc);
					node.tag = base;
					node.quasi = this.parseTemplate({ isTagged: true });
					base = this.finishNode(node, 'TaggedTemplateExpression');
				}
				return base;
			}

			parseGetterSetter(prop) {
				prop.kind = prop.key.name;
				this.parsePropertyName(prop);
				const typeParameters = this.tsTryParseTypeParameters(this.tsParseConstModifier);
				prop.value = this.parseMethod(false);
				if (typeParameters) prop.value.typeParameters = typeParameters;
				// here is getGetterSetterExpectedParamCount
				let paramCount = prop.kind === 'get' ? 0 : 1;
				const firstParam = prop.value.params[0];
				const hasContextParam = firstParam && this.isThisParam(firstParam);
				paramCount = hasContextParam ? paramCount + 1 : paramCount;
				// end
				if (prop.value.params.length !== paramCount) {
					let start = prop.value.start;
					if (prop.kind === 'get') this.raiseRecoverable(start, 'getter should have no params');
					else this.raiseRecoverable(start, 'setter should have exactly one param');
				} else {
					if (prop.kind === 'set' && prop.value.params[0].type === 'RestElement')
						this.raiseRecoverable(prop.value.params[0].start, 'Setter cannot use rest params');
				}
			}

			parsePropertyValue(
				prop,
				isPattern,
				isGenerator,
				isAsync,
				startPos,
				startLoc,
				refDestructuringErrors,
				containsEsc
			) {
				// Handle generic methods in object literals: { x<T>() {} }
				if (this.tsMatchLeftRelational()) {
					if (isPattern) this.unexpected();
					prop.kind = 'init';
					prop.method = true;
					const typeParameters = this.tsTryParseTypeParameters(this.tsParseConstModifier);
					prop.value = this.parseMethod(isGenerator, isAsync);
					if (typeParameters) prop.value.typeParameters = typeParameters;
					return;
				}
				return super.parsePropertyValue(
					prop,
					isPattern,
					isGenerator,
					isAsync,
					startPos,
					startLoc,
					refDestructuringErrors,
					containsEsc
				);
			}

			parseProperty(isPattern, refDestructuringErrors) {
				if (!isPattern) {
					let decorators = [];

					if (this.match(tokTypes.at)) {
						while (this.match(tokTypes.at)) {
							decorators.push(this.parseDecorator());
						}
					}

					const property = super.parseProperty(isPattern, refDestructuringErrors);

					if (property.type === 'SpreadElement') {
						if (decorators.length)
							this.raise(property.start, DecoratorsError.SpreadElementDecorator);
					}

					if (decorators.length) {
						property.decorators = decorators;
						decorators = [];
					}

					return property;
				}

				return super.parseProperty(isPattern, refDestructuringErrors);
			}

			parseCatchClauseParam() {
				const param = this.parseBindingAtom();
				let simple = param.type === 'Identifier';
				// Acorn only lets `var` redeclare a simple catch parameter, per the spec's
				// Annex B carve-out. TypeScript accepts `catch ({ x }) { var x; }` too, so
				// every catch scope gets the carve-out here.
				this.enterScope(acornScope.SCOPE_SIMPLE_CATCH);
				this.checkLValPattern(
					param,
					simple ? acornScope.BIND_SIMPLE_CATCH : acornScope.BIND_LEXICAL
				);
				// start add ts support
				const type = this.tsTryParseTypeAnnotation();
				if (type) {
					param.typeAnnotation = type;
					this.resetEndLocation(param);
				}

				this.expect(tt.parenR);

				return param;
			}

			parseClass(node: any, isStatement: boolean | 'nullableID'): any {
				const oldInAbstractClass = this.inAbstractClass;
				this.inAbstractClass = !!(node as any).abstract;
				try {
					this.next();
					this.takeDecorators(node);

					// ---start origin parseClass
					// ecma-262 14.6 Class Definitions
					// A class definition is always strict mode code.
					const oldStrict = this.strict;
					this.strict = true;

					this.parseClassId(node, isStatement);
					this.parseClassSuper(node);

					const privateNameMap = this.enterClassBody();

					const classBody = this.startNode();
					let hadConstructor = false;
					classBody.body = [];
					let decorators = [];

					this.expect(tt.braceL);
					while (this.type !== tt.braceR) {
						if (this.match(tokTypes.at)) {
							decorators.push(this.parseDecorator());
							continue;
						}
						const element = this.parseClassElement(node.superClass !== null);

						if (decorators.length) {
							element.decorators = decorators;
							this.resetStartLocationFromNode(element, decorators[0]);
							decorators = [];
						}

						if (element) {
							classBody.body.push(element);
							if (
								element.type === 'MethodDefinition' &&
								element.kind === 'constructor' &&
								element.value.type === 'FunctionExpression'
							) {
								if (hadConstructor) {
									this.raiseRecoverable(element.start, 'Duplicate constructor in the same class');
								}
								hadConstructor = true;

								if (element.decorators && element.decorators.length > 0) {
									this.raise(element.start, DecoratorsError.DecoratorConstructor);
								}
							} else if (
								element.key &&
								element.key.type === 'PrivateIdentifier' &&
								element.value?.type !== 'TSDeclareMethod'
							) {
								const privateName = element.key.name;
								const conflicted = this.parseEffects.modify(
									privateNameMap,
									privateName,
									(current) => resolvePrivateNameConflict(current, element)
								);
								if (conflicted) {
									this.raiseRecoverable(
										element.key.start,
										`Identifier '#${privateName}' has already been declared`
									);
								}
							}
						}
					}
					this.strict = oldStrict;
					this.next();

					if (decorators.length) {
						this.raise(this.start, DecoratorsError.TrailingDecorator);
					}

					node.body = this.finishNode(classBody, 'ClassBody');

					this.exitClassBody();
					return this.finishNode(node, isStatement ? 'ClassDeclaration' : 'ClassExpression');
					// ---end
				} finally {
					this.inAbstractClass = oldInAbstractClass;
				}
			}

			parseClassFunctionParams() {
				const typeParameters = this.tsTryParseTypeParameters();
				let params = this.parseBindingList(tt.parenR, false, this.ecmaVersion >= 8, true);
				if (typeParameters) params.typeParameters = typeParameters;

				return params;
			}

			parseMethod(
				isGenerator: boolean,
				isAsync?: boolean,
				allowDirectSuper?: boolean,
				inClassScope?: boolean,
				method?: any
			) {
				let node = this.startNode(),
					oldYieldPos = this.yieldPos,
					oldAwaitPos = this.awaitPos,
					oldAwaitIdentPos = this.awaitIdentPos;
				this.initFunction(node);
				if (this.ecmaVersion >= 6) node.generator = isGenerator;
				if (this.ecmaVersion >= 8) node.async = !!isAsync;

				this.yieldPos = 0;
				this.awaitPos = 0;
				this.awaitIdentPos = 0;
				this.enterScope(
					functionFlags(isAsync, node.generator) |
						acornScope.SCOPE_SUPER |
						(allowDirectSuper ? acornScope.SCOPE_DIRECT_SUPER : 0)
				);
				this.expect(tt.parenL);
				node.params = this.parseClassFunctionParams();
				this.checkYieldAwaitInDefaultParams();
				this.parseFunctionBody(node, false, true, false, {
					isClassMethod: inClassScope
				});
				this.yieldPos = oldYieldPos;
				this.awaitPos = oldAwaitPos;
				this.awaitIdentPos = oldAwaitIdentPos;

				if (method && method.abstract) {
					const hasBody = !!node.body;
					if (hasBody) {
						const { key } = method;
						this.raise(
							method.start,
							TypeScriptError.AbstractMethodHasImplementation({
								methodName:
									key.type === 'Identifier' && !method.computed
										? key.name
										: `[${this.input.slice(key.start, key.end)}]`
							})
						);
					}
				}
				return this.finishNode(node, 'FunctionExpression');
			}

			static parse(input: string, options: Options) {
				if (options.locations === false) {
					throw new Error(`You have to enable options.locations while using acorn-typescript`);
				} else {
					options.locations = true;
				}

				const parser = new this(options, input);
				if (dts) {
					parser.isAmbientContext = true;
				}
				return parser.parse();
			}

			static parseExpressionAt(input: string, pos: number, options: Options) {
				if (options.locations === false) {
					throw new Error(`You have to enable options.locations while using acorn-typescript`);
				} else {
					options.locations = true;
				}

				const parser = new this(options, input, pos);
				if (dts) {
					parser.isAmbientContext = true;
				}
				parser.nextToken();
				return parser.parseExpression();
			}

			parseImportSpecifier() {
				const isMaybeTypeOnly = this.ts_isContextual(tokTypes.type);

				if (isMaybeTypeOnly) {
					let node = this.startNode();
					node.imported = this.parseModuleExportName();
					this.parseTypeOnlyImportExportSpecifier(
						node,
						/* isImport */ true,
						this.importOrExportOuterKind === 'type'
					);
					return this.finishNode(node, 'ImportSpecifier');
				}

				if (this.importOrExportOuterKind === 'type') {
					// `import type { A } from '...'` binds A in the type namespace only. acorn's
					// own specifier parsing always binds lexically, which would make a following
					// `const A = 1` a duplicate declaration; TypeScript allows the two to coexist.
					const node = this.startNode();
					node.imported = this.parseModuleExportName();
					if (this.eatContextual('as')) {
						node.local = this.parseIdent();
					} else {
						this.checkUnreserved(node.imported);
						node.local = node.imported;
					}
					this.checkLValSimple(node.local, acornScope.BIND_TS_TYPE);
					node.importKind = 'value';
					return this.finishNode(node, 'ImportSpecifier');
				}

				const node = this.startNode();
				node.imported = this.parseModuleExportName();
				if (this.eatContextual('as')) {
					node.local = this.parseIdent();
				} else {
					this.checkUnreserved(node.imported);
					node.local = node.imported;
				}
				this.checkLValSimple(node.local, acornScope.BIND_FLAGS_TS_IMPORT);
				node.importKind = 'value';
				return this.finishNode(node, 'ImportSpecifier');
			}

			parseImportDefaultSpecifier() {
				const node = this.startNode();
				node.local = this.parseIdent();
				this.checkLValSimple(node.local, acornScope.BIND_FLAGS_TS_IMPORT);
				return this.finishNode(node, 'ImportDefaultSpecifier');
			}

			parseImportNamespaceSpecifier() {
				const node = this.startNode();
				this.next();
				this.expectContextual('as');
				node.local = this.parseIdent();
				this.checkLValSimple(node.local, acornScope.BIND_FLAGS_TS_IMPORT);
				return this.finishNode(node, 'ImportNamespaceSpecifier');
			}

			parseExportSpecifier(exports) {
				const isMaybeTypeOnly = this.ts_isContextual(tokTypes.type);
				const isString = this.match(tt.string);
				if (!isString && isMaybeTypeOnly) {
					let node = this.startNode();

					node.local = this.parseModuleExportName();
					this.parseTypeOnlyImportExportSpecifier(
						node,
						/* isImport */ false,
						this.importOrExportOuterKind === 'type'
					);
					this.finishNode(node, 'ExportSpecifier');
					this.checkExport(exports, node.exported, node.exported.start);
					return node;
				} else {
					const node = super.parseExportSpecifier(exports);
					node.exportKind = 'value';
					return node;
				}
			}

			parseTypeOnlyImportExportSpecifier(
				node: any,
				isImport: boolean,
				isInTypeOnlyImportExport: boolean
			): void {
				const leftOfAsKey = isImport ? 'imported' : 'local';
				const rightOfAsKey = isImport ? 'local' : 'exported';

				let leftOfAs = node[leftOfAsKey];
				let rightOfAs;

				let hasTypeSpecifier = false;
				let canParseAsKeyword = true;

				const loc = leftOfAs.start;

				if (this.isContextual('as')) {
					// { type as ...? }
					const firstAs = this.parseIdent();
					if (this.isContextual('as')) {
						// { type as as ...? }
						const secondAs = this.parseIdent();
						if (tokenIsKeywordOrIdentifier(this.type)) {
							// { type as as something }
							hasTypeSpecifier = true;
							leftOfAs = firstAs;
							rightOfAs = isImport ? this.parseIdent() : this.parseModuleExportName();
							canParseAsKeyword = false;
						} else {
							// { type as as }
							rightOfAs = secondAs;
							canParseAsKeyword = false;
						}
					} else if (tokenIsKeywordOrIdentifier(this.type)) {
						// { type as something }
						canParseAsKeyword = false;
						rightOfAs = isImport ? this.parseIdent() : this.parseModuleExportName();
					} else {
						// { type as }
						hasTypeSpecifier = true;
						leftOfAs = firstAs;
					}
				} else if (tokenIsKeywordOrIdentifier(this.type) || this.match(tt.string)) {
					// { type something ...? }
					hasTypeSpecifier = true;
					if (isImport && !this.match(tt.string)) {
						leftOfAs = super.parseIdent(true);
						if (!this.isContextual('as')) {
							this.checkUnreserved(leftOfAs);
						}
					} else {
						leftOfAs = this.parseModuleExportName();
					}
				}
				if (hasTypeSpecifier && isInTypeOnlyImportExport) {
					this.raise(
						loc,
						isImport
							? TypeScriptError.TypeModifierIsUsedInTypeImports
							: TypeScriptError.TypeModifierIsUsedInTypeExports
					);
				}

				node[leftOfAsKey] = leftOfAs;
				node[rightOfAsKey] = rightOfAs;
				const kindKey = isImport ? 'importKind' : 'exportKind';
				node[kindKey] = hasTypeSpecifier ? 'type' : 'value';
				if (canParseAsKeyword && this.eatContextual('as')) {
					node[rightOfAsKey] = isImport ? this.parseIdent() : this.parseModuleExportName();
				}
				if (!node[rightOfAsKey]) {
					node[rightOfAsKey] = this.copyNode(node[leftOfAsKey]);
				}
				if (isImport) {
					// A type-only specifier introduces a name in the type namespace only, so a
					// value of the same name may be declared alongside it.
					this.checkLValSimple(
						node[rightOfAsKey],
						node[kindKey] === 'type' || isInTypeOnlyImportExport
							? acornScope.BIND_TS_TYPE
							: acornScope.BIND_FLAGS_TS_IMPORT
					);
				}
			}

			raiseCommonCheck(pos: number, message: string, recoverable: boolean) {
				if (
					this.isAmbientContext &&
					(/^The keyword '.*' is reserved$/.test(message) ||
						/^Binding \w+ in strict mode$/.test(message) ||
						/^Assigning to \w+ in strict mode$/.test(message) ||
						/^Cannot use keyword 'await' outside an async function$/.test(message) ||
						/^Cannot use 'await' as identifier inside an async function$/.test(message) ||
						/^Cannot use \w+ in class static initialization block$/.test(message) ||
						/^Cannot use 'arguments' in class field initializer$/.test(message) ||
						message === "Classes can't have a static field named 'prototype'")
				) {
					return;
				}

				switch (message) {
					case "'import' and 'export' may appear only with 'sourceType: module'": {
						if (this.scopeStack.length > 1) return;
						// An import alias is a TypeScript construct that is as legal in a script
						// as in a module: `import A = ns.a;` does not make the file a module, and
						// TypeScript relies on that to allow names like `await` as the alias.
						if (this.type === tt._import) {
							const ahead = this.lookahead();
							const ahead2 = this.lookahead(2);
							if (tokenIsKeywordOrIdentifier(ahead.type) && ahead2.type === tt.eq) return;
							if (
								ahead.type === tokTypes.type &&
								tokenIsKeywordOrIdentifier(ahead2.type) &&
								this.lookahead(3).type === tt.eq
							) {
								return;
							}
						}
						break;
					}
					case "Illegal 'use strict' directive in function with non-simple parameter list":
						// TypeScript only reports a 'use strict' directive in a function with a
						// non-simple parameter list when targeting ES2016 or later; at ES2015 the
						// parameters are downlevelled into simple ones and the emitted code is
						// legal. The target is not known here, so side with the lenient outcome.
						return;
					case 'Comma is not permitted after the rest element': {
						if (this.isAmbientContext && this.match(tt.comma) && this.lookaheadCharCode() === 41) {
							this.next();
							return;
						} else {
							return super.raise(pos, message);
						}
					}
				}

				return recoverable ? super.raiseRecoverable(pos, message) : super.raise(pos, message);
			}

			raiseRecoverable(pos: number, message: string) {
				return this.raiseCommonCheck(pos, message, true);
			}

			raise(pos: number, message: string) {
				return this.raiseCommonCheck(pos, message, true);
			}

			updateContext(prevType) {
				const { type } = this;
				if (type == tt.braceL) {
					var curContext = this.curContext();
					if (curContext == tsTokContexts.tc_oTag) {
						this.parseEffects.append(this.context, tokContexts.b_expr);
					} else if (curContext == tsTokContexts.tc_expr) {
						this.parseEffects.append(this.context, tokContexts.b_tmpl);
					} else {
						super.updateContext(prevType);
					}
					this.exprAllowed = true;
				} else if (type === tt.slash && prevType === tokTypes.jsxTagStart) {
					// Do not consider JSX expr -> JSX open tag -> ... anymore.
					this.parseEffects.truncate(this.context, this.context.length - 2);
					this.parseEffects.append(this.context, tsTokContexts.tc_cTag); // reconsider as closing
					// tag context
					this.exprAllowed = false;
				} else {
					return super.updateContext(prevType);
				}
			}

			// Parses JSX opening tag starting after '<'.

			jsx_parseOpeningElementAt(startPos, startLoc): any {
				let node = this.startNodeAt(startPos, startLoc);
				let nodeName = this.jsx_parseElementName();
				if (nodeName) node.name = nodeName;

				if (this.match(tt.relational) || this.match(tt.bitShift)) {
					const typeArguments = this.tsTryParseAndCatch(() =>
						this.tsParseTypeArgumentsInExpression()
					);
					if (typeArguments) node.typeArguments = typeArguments;
				}

				node.attributes = [];
				while (this.type !== tt.slash && this.type !== tokTypes.jsxTagEnd)
					node.attributes.push(this.jsx_parseAttribute());
				node.selfClosing = this.eat(tt.slash);
				this.expect(tokTypes.jsxTagEnd);
				return this.finishNode(node, nodeName ? 'JSXOpeningElement' : 'JSXOpeningFragment');
			}

			enterScope(flags: any) {
				const isTypeScriptModule = flags === TS_SCOPE_TS_MODULE;
				if (isTypeScriptModule) {
					this.parseEffects.append(this.importsStack, []);
				}

				const acornFlags = isTypeScriptModule ? flags | acornScope.SCOPE_CLASS_STATIC_BLOCK : flags;
				super.enterScope(acornFlags);
				const scope = super.currentScope();

				scope.types = [];

				scope.enums = [];

				scope.constEnums = [];

				scope.classes = [];

				scope.exportOnlyBindings = [];
			}

			exitScope() {
				const scope = super.currentScope();

				if (scope.flags & TS_SCOPE_TS_MODULE) {
					this.parseEffects.pop(this.importsStack);
				}

				super.exitScope();
			}

			hasImport(name: string, allowShadow?: boolean) {
				const len = this.importsStack.length;
				if (this.importsStack[len - 1].indexOf(name) > -1) {
					return true;
				}
				if (!allowShadow && len > 1) {
					for (let i = 0; i < len - 1; i++) {
						if (this.importsStack[i].indexOf(name) > -1) return true;
					}
				}
				return false;
			}

			maybeExportDefined(scope: any, name: string) {
				if (this.inModule && scope.flags & acornScope.SCOPE_TOP) {
					this.parseEffects.remove(this.undefinedExports, name);
				}
			}

			declareName(name: string, bindingType: number, pos: any) {
				if (bindingType & acornScope.BIND_FLAGS_TS_IMPORT) {
					if (this.hasImport(name, true)) {
						this.raise(pos, `Identifier '${name}' has already been declared.`);
					}
					this.parseEffects.append(this.importsStack[this.importsStack.length - 1], name);
					return;
				}

				const scope = this.currentScope();
				if (bindingType & acornScope.BIND_FLAGS_TS_EXPORT_ONLY) {
					this.maybeExportDefined(scope, name);
					this.parseEffects.append(scope.exportOnlyBindings, name);
					return;
				}

				if (
					bindingType === acornScope.BIND_TS_TYPE ||
					bindingType === acornScope.BIND_TS_INTERFACE
				) {
					if (bindingType === acornScope.BIND_TS_TYPE && scope.types.includes(name)) {
						this.raise(pos, `type '${name}' has already been declared.`);
					}
					this.parseEffects.append(scope.types, name);
				} else if (bindingType & acornScope.BIND_FLAGS_TS_ENUM) {
					if (scope.enums.includes(name)) return;
					super.declareName(name, acornScope.BIND_LEXICAL, pos);
				} else {
					super.declareName(name, bindingType, pos);
				}

				if (bindingType & acornScope.BIND_FLAGS_TS_ENUM) {
					this.parseEffects.append(scope.enums, name);
				}
				if (bindingType & acornScope.BIND_FLAGS_TS_CONST_ENUM) {
					this.parseEffects.append(scope.constEnums, name);
				}
				if (bindingType & acornScope.BIND_FLAGS_CLASS) {
					this.parseEffects.append(scope.classes, name);
				}
			}

			checkLocalExport(id) {
				const { name } = id;

				if (this.hasImport(name)) return;

				const len = this.scopeStack.length;
				for (let i = len - 1; i >= 0; i--) {
					const scope = this.scopeStack[i];
					if (scope.types.indexOf(name) > -1 || scope.exportOnlyBindings.indexOf(name) > -1) return;
				}

				// The scan above finds types and export-only bindings, but not a plain value
				// declared in a namespace or module body, so
				// `declare namespace Q { function f(): void; export { f }; }` still looked
				// undefined: acorn's own check only ever consults the top-level module scope.
				// An export cannot appear anywhere but the top level in JavaScript, so a
				// nested scope here means we are inside one of those bodies.
				if (len > 1) return;

				super.checkLocalExport(id);
			}
		}

		return TypeScriptParser;
	};
}
