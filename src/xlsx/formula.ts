import type { XlsxCell, XlsxSheet, XlsxStyle } from "../api";

/**
 * 轻量公式求值与数字格式化：
 * - 支持算术/比较/连接、单元格与区域引用、跨表引用
 * - 常用函数：SUM/AVERAGE/COUNT/COUNTA/MIN/MAX/PRODUCT/MEDIAN/ROUND/ABS/INT/
 *   SQRT/POWER/MOD/IF/IFERROR/AND/OR/NOT/SUMIF/COUNTIF/AVERAGEIF/LEFT/RIGHT/MID/
 *   LEN/TRIM/UPPER/LOWER/CONCATENATE/TODAY/NOW
 * - 写回文件时同时把求值结果作为公式缓存值，并让 Excel/WPS 打开时全量重算
 */

export type XlsxValue = number | string | boolean | null | XlsxErr | XlsxRange;

export interface XlsxErr {
  err: string;
}

export interface XlsxRange {
  kind: "range";
  sheet: string;
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

function isErr(v: unknown): v is XlsxErr {
  return !!v && typeof v === "object" && "err" in (v as object);
}

function isRange(v: unknown): v is XlsxRange {
  return !!v && typeof v === "object" && (v as XlsxRange).kind === "range";
}

const err = (e: string): XlsxErr => ({ err: e });

export function colToName(c: number): string {
  let n = c + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function cellName(r: number, c: number): string {
  return `${colToName(c)}${r + 1}`;
}

function colFromName(name: string): number {
  let n = 0;
  for (const ch of name.toUpperCase()) {
    if (ch < "A" || ch > "Z") return -1;
    n = n * 26 + (ch.charCodeAt(0) - 64);
  }
  return n - 1;
}

export function parseA1(ref: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const c = colFromName(m[1]);
  const r = parseInt(m[2], 10) - 1;
  if (c < 0 || r < 0) return null;
  return { r, c };
}

/* ---------- 词法 ---------- */

type TokKind = "num" | "str" | "ident" | "sheet" | "op" | "lparen" | "rparen" | "comma" | "eof";
interface Tok {
  k: TokKind;
  v: string;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let s = "";
      i += 1;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            s += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        s += src[i++];
      }
      out.push({ k: "str", v: s });
      continue;
    }
    if (ch === "'") {
      let s = "";
      i += 1;
      while (i < src.length) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            s += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        s += src[i++];
      }
      if (src[i] === "!") {
        i += 1;
        out.push({ k: "sheet", v: s });
      } else {
        out.push({ k: "ident", v: s });
      }
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let s = ch;
      i += 1;
      while (i < src.length && /[0-9.]/.test(src[i])) s += src[i++];
      if (src[i] === "e" || src[i] === "E") {
        let j = i + 1;
        if (src[j] === "+" || src[j] === "-") j += 1;
        if (/[0-9]/.test(src[j] ?? "")) {
          s += src.slice(i, j);
          i = j;
          while (i < src.length && /[0-9]/.test(src[i])) s += src[i++];
        }
      }
      out.push({ k: "num", v: s });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let s = ch;
      i += 1;
      while (i < src.length && /[A-Za-z0-9_.$]/.test(src[i])) s += src[i++];
      // 工作表限定：Sheet1!A1 / 'My Sheet'!A1
      if (src[i] === "!") {
        i += 1;
        out.push({ k: "sheet", v: s });
      } else {
        out.push({ k: "ident", v: s });
      }
      continue;
    }
    if (ch === "(") {
      out.push({ k: "lparen", v: ch });
      i += 1;
      continue;
    }
    if (ch === ")") {
      out.push({ k: "rparen", v: ch });
      i += 1;
      continue;
    }
    if (ch === "," || ch === "，") {
      out.push({ k: "comma", v: "," });
      i += 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["<>", "<=", ">="].includes(two)) {
      out.push({ k: "op", v: two });
      i += 2;
      continue;
    }
    if ("+-*/^&=<>%".includes(ch)) {
      out.push({ k: "op", v: ch });
      i += 1;
      continue;
    }
    // 不认识的字符直接跳过，避免死循环
    i += 1;
  }
  out.push({ k: "eof", v: "" });
  return out;
}

/* ---------- 语法树 ---------- */

type Node =
  | { t: "lit"; v: number | string | boolean | null }
  | { t: "ref"; sheet?: string; r: number; c: number }
  | { t: "range"; sheet?: string; r1: number; c1: number; r2: number; c2: number }
  | { t: "name"; name: string }
  | { t: "unary"; op: string; a: Node }
  | { t: "percent"; a: Node }
  | { t: "binary"; op: string; a: Node; b: Node }
  | { t: "call"; name: string; args: Node[] };

class Parser {
  private toks: Tok[];
  private pos = 0;

  constructor(toks: Tok[]) {
    this.toks = toks;
  }

  private peek(): Tok {
    return this.toks[this.pos] ?? { k: "eof", v: "" };
  }

  private next(): Tok {
    return this.toks[this.pos++] ?? { k: "eof", v: "" };
  }

  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === "op" && t.v === v;
  }

  parse(): Node {
    return this.parseCompare();
  }

  private parseCompare(): Node {
    let left = this.parseConcat();
    while (this.peek().k === "op" && ["=", "<>", "<", ">", "<=", ">="].includes(this.peek().v)) {
      const op = this.next().v;
      left = { t: "binary", op, a: left, b: this.parseConcat() };
    }
    return left;
  }

  private parseConcat(): Node {
    let left = this.parseAdd();
    while (this.isOp("&")) {
      this.next();
      left = { t: "binary", op: "&", a: left, b: this.parseAdd() };
    }
    return left;
  }

  private parseAdd(): Node {
    let left = this.parseMul();
    while (this.peek().k === "op" && (this.peek().v === "+" || this.peek().v === "-")) {
      const op = this.next().v;
      left = { t: "binary", op, a: left, b: this.parseMul() };
    }
    return left;
  }

  private parseMul(): Node {
    let left = this.parsePow();
    while (this.peek().k === "op" && (this.peek().v === "*" || this.peek().v === "/")) {
      const op = this.next().v;
      left = { t: "binary", op, a: left, b: this.parsePow() };
    }
    return left;
  }

  private parsePow(): Node {
    let left = this.parseUnary();
    while (this.isOp("^")) {
      this.next();
      left = { t: "binary", op: "^", a: left, b: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Node {
    if (this.isOp("+") || this.isOp("-")) {
      const op = this.next().v;
      return { t: "unary", op, a: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parseRefOrName(sheet?: string): Node {
    const t = this.peek();
    if (t.k !== "ident") {
      // 例如 =Sheet1!A1 后缺标识符
      this.next();
      return { t: "lit", v: "" };
    }
    this.next();
    const first = t.v;
    const a1 = parseA1(first);
    if (a1) {
      // 区域 A1:B5
      if (this.isOp(":")) {
        this.next();
        const second = this.peek();
        if (second.k === "ident") {
          this.next();
          const b = parseA1(second.v);
          if (b) {
            return {
              t: "range",
              sheet,
              r1: Math.min(a1.r, b.r),
              c1: Math.min(a1.c, b.c),
              r2: Math.max(a1.r, b.r),
              c2: Math.max(a1.c, b.c),
            };
          }
        }
      }
      return { t: "ref", sheet, r: a1.r, c: a1.c };
    }
    if (this.peek().k === "lparen") {
      this.next();
      const args: Node[] = [];
      if (this.peek().k !== "rparen") {
        while (true) {
          args.push(this.parseCompare());
          if (this.peek().k === "comma") {
            this.next();
            continue;
          }
          break;
        }
      }
      if (this.peek().k === "rparen") this.next();
      return { t: "call", name: first.toUpperCase(), args };
    }
    const up = first.toUpperCase();
    if (up === "TRUE") return { t: "lit", v: true };
    if (up === "FALSE") return { t: "lit", v: false };
    return { t: "name", name: up };
  }

  private parsePrimary(): Node {
    const t = this.peek();
    if (t.k === "num") {
      this.next();
      return { t: "lit", v: Number(t.v) };
    }
    if (t.k === "str") {
      this.next();
      return { t: "lit", v: t.v };
    }
    if (t.k === "sheet") {
      this.next();
      return this.parseRefOrName(t.v);
    }
    if (t.k === "lparen") {
      this.next();
      const node = this.parseCompare();
      if (this.peek().k === "rparen") this.next();
      return node;
    }
    if (t.k === "ident") {
      const node = this.parseRefOrName();
      // 百分比后缀：50%
      let out = node;
      while (this.isOp("%")) {
        this.next();
        out = { t: "percent", a: out };
      }
      return out;
    }
    this.next();
    return { t: "lit", v: null };
  }
}

/* ---------- 求值 ---------- */

export interface EvalContext {
  currentSheet: string;
  getSheet: (name: string) => XlsxSheet | undefined;
  cache: Map<string, XlsxValue>;
  visiting: Set<string>;
}

export function cellKey(sheet: string, r: number, c: number): string {
  return `${sheet}!${r}:${c}`;
}

export function getCell(sheet: XlsxSheet, r: number, c: number): XlsxCell | undefined {
  if (r === 0) {
    // 第一行常被缓存为空，直接线性查找即可
  }
  const row = sheet.rows.find((x) => x.r === r);
  return row?.cells.find((x) => x.c === c);
}

function cellRawValue(sheetName: string, sheet: XlsxSheet | undefined, r: number, c: number, ctx: EvalContext): XlsxValue {
  if (!sheet) return null;
  const cell = getCell(sheet, r, c);
  if (!cell) return null;
  if (cell.formula) return evalCellValue(sheetName, r, c, cell, ctx);
  if (cell.kind === "number" || cell.kind === "date") {
    if (cell.rawNumber !== undefined) return cell.rawNumber;
    const n = Number(cell.text);
    return Number.isFinite(n) ? n : cell.text;
  }
  if (cell.kind === "bool") return cell.text.toUpperCase() === "TRUE";
  if (cell.kind === "error") return err(cell.text || "#VALUE!");
  return cell.text;
}

function evalCellValue(sheetName: string, r: number, c: number, cell: XlsxCell, ctx: EvalContext): XlsxValue {
  if (!cell.formula) return cellRawValue(sheetName, ctx.getSheet(sheetName), r, c, ctx);
  const key = cellKey(sheetName, r, c);
  if (ctx.cache.has(key)) return ctx.cache.get(key) as XlsxValue;
  if (ctx.visiting.has(key)) return err("#REF!");
  ctx.visiting.add(key);
  let val: XlsxValue;
  try {
    val = evalFormula(cell.formula, ctx);
  } catch {
    val = err("#VALUE!");
  }
  ctx.visiting.delete(key);
  ctx.cache.set(key, val);
  return val;
}

export function evalFormula(formula: string, ctx: EvalContext): XlsxValue {
  const src = formula.trim().replace(/^=/, "");
  if (!src) return null;
  const ast = new Parser(tokenize(src)).parse();
  return evalNode(ast, ctx);
}

function rangeValues(rg: XlsxRange, ctx: EvalContext): XlsxValue[] {
  const sh = ctx.getSheet(rg.sheet);
  if (!sh) return [];
  const out: XlsxValue[] = [];
  for (let r = rg.r1; r <= rg.r2; r += 1) {
    for (let c = rg.c1; c <= rg.c2; c += 1) {
      out.push(cellRawValue(rg.sheet, sh, r, c, ctx));
    }
  }
  return out;
}

function valuesOf(args: Node[], ctx: EvalContext): XlsxValue[] {
  const out: XlsxValue[] = [];
  for (const a of args) {
    const v = evalNode(a, ctx);
    if (isErr(v)) {
      out.push(v);
    } else if (isRange(v)) {
      out.push(...rangeValues(v, ctx));
    } else {
      out.push(v);
    }
  }
  return out;
}

function toNumber(v: XlsxValue): number | XlsxErr {
  if (isErr(v)) return v;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === null) return 0;
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") return 0;
    const n = Number(t.replace(/[,¥￥$€£\s]/g, ""));
    return Number.isFinite(n) ? n : err("#VALUE!");
  }
  if (isRange(v)) {
    // 区域参与标量运算时取左上角（由调用方展开）
    return err("#VALUE!");
  }
  return err("#VALUE!");
}

function toText(v: XlsxValue): string {
  if (isErr(v)) return v.err;
  if (v === null) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return formatGeneral(v);
  if (typeof v === "string") return v;
  return "";
}

function toBool(v: XlsxValue): boolean {
  if (isErr(v)) return false;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.toUpperCase() === "TRUE";
  return false;
}

function evalNode(node: Node, ctx: EvalContext): XlsxValue {
  switch (node.t) {
    case "lit":
      return node.v;
    case "ref": {
      const sheetName = node.sheet ?? ctx.currentSheet;
      // 单元格坐标越界或工作表不存在
      const sheet = ctx.getSheet(sheetName);
      if (!sheet) return err("#REF!");
      if (node.r >= 200000 || node.c >= 16384) return err("#REF!");
      const cell = getCell(sheet, node.r, node.c);
      if (!cell) return null;
      return cellRawValue(sheetName, sheet, node.r, node.c, ctx);
    }
    case "range": {
      const sheetName = node.sheet ?? ctx.currentSheet;
      if (!ctx.getSheet(sheetName)) return err("#REF!");
      return { kind: "range", sheet: sheetName, r1: node.r1, c1: node.c1, r2: node.r2, c2: node.c2 };
    }
    case "name": {
      if (node.name === "TRUE") return true;
      if (node.name === "FALSE") return false;
      return err("#NAME?");
    }
    case "percent": {
      const v = toNumber(evalNode(node.a, ctx));
      return isErr(v) ? v : v / 100;
    }
    case "unary": {
      const v = toNumber(evalNode(node.a, ctx));
      if (isErr(v)) return v;
      return node.op === "-" ? -v : v;
    }
    case "binary": {
      const a = evalNode(node.a, ctx);
      const b = evalNode(node.b, ctx);
      if (isErr(a)) return a;
      if (isErr(b)) return b;
      if (node.op === "&") return toText(a) + toText(b);
      if (["=", "<>", "<", ">", "<=", ">="].includes(node.op)) {
        let cmp = 0;
        if (typeof a === "string" && typeof b === "string") {
          cmp = a.localeCompare(b);
        } else if (typeof a === "boolean" || typeof b === "boolean") {
          cmp = Number(toBool(a)) - Number(toBool(b));
        } else if (typeof a === "number" && typeof b === "number") {
          cmp = a - b;
        } else if (a === null && b === null) {
          cmp = 0;
        } else if (a === null) {
          const nb = toNumber(b);
          cmp = isErr(nb) ? (toText(a).localeCompare(toText(b)) || 0) : -nb;
          if (typeof b === "number") cmp = -b;
        } else if (b === null) {
          cmp = typeof a === "number" ? a : toText(a).localeCompare(toText(b));
        } else {
          const na = toNumber(a);
          const nb = toNumber(b);
          if (isErr(na) || isErr(nb)) cmp = toText(a).localeCompare(toText(b));
          else cmp = na - nb;
        }
        switch (node.op) {
          case "=":
            return cmp === 0;
          case "<>":
            return cmp !== 0;
          case "<":
            return cmp < 0;
          case ">":
            return cmp > 0;
          case "<=":
            return cmp <= 0;
          default:
            return cmp >= 0;
        }
      }
      const x = toNumber(a);
      const y = toNumber(b);
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      switch (node.op) {
        case "+":
          return x + y;
        case "-":
          return x - y;
        case "*":
          return x * y;
        case "/":
          if (y === 0) return err("#DIV/0!");
          return x / y;
        case "^":
          return Math.pow(x, y);
        default:
          return err("#VALUE!");
      }
    }
    case "call":
      return evalCall(node.name, node.args, ctx);
  }
}

function numericArg(node: Node, ctx: EvalContext): number | XlsxErr {
  const v = evalNode(node, ctx);
  if (isErr(v)) return v;
  if (isRange(v)) {
    const vals = rangeValues(v, ctx);
    const first = vals.find((x) => typeof x === "number");
    return typeof first === "number" ? first : 0;
  }
  return toNumber(v);
}

function matchCriteria(v: XlsxValue, crit: XlsxValue): boolean {
  if (isErr(v) || isErr(crit)) return false;
  if (typeof crit === "number") return typeof v === "number" && Math.abs(v - crit) < 1e-9;
  if (typeof crit === "boolean") return typeof v === "boolean" && v === crit;
  const cs = toText(crit);
  const opMatch = /^(<=|>=|<>|<|>|=)(.*)$/.exec(cs);
  if (opMatch) {
    const op = opMatch[1];
    const rest = opMatch[2];
    const target = Number(rest);
    if (rest.trim() !== "" && Number.isFinite(target) && typeof v === "number") {
      switch (op) {
        case ">":
          return v > target;
        case ">=":
          return v >= target;
        case "<":
          return v < target;
        case "<=":
          return v <= target;
        case "=":
          return Math.abs(v - target) < 1e-9;
        case "<>":
          return Math.abs(v - target) >= 1e-9;
      }
    }
    const vs = toText(v);
    switch (op) {
      case "=":
        return vs === rest;
      case "<>":
        return vs !== rest;
      case ">":
        return vs > rest;
      case ">=":
        return vs >= rest;
      case "<":
        return vs < rest;
      default:
        return vs <= rest;
    }
  }
  // 通配符 * ?
  if (/[*?]/.test(cs)) {
    const re = new RegExp(
      "^" +
        cs
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".") +
        "$",
      "i",
    );
    return re.test(toText(v));
  }
  if (typeof v === "string") return v.toLowerCase() === cs.toLowerCase();
  return toText(v) === cs;
}

function evalCall(name: string, args: Node[], ctx: EvalContext): XlsxValue {
  if (name === "IF") {
    if (args.length < 2) return err("#VALUE!");
    const cond = evalNode(args[0], ctx);
    if (isErr(cond)) return cond;
    return toBool(cond) ? evalNode(args[1], ctx) : args[2] ? evalNode(args[2], ctx) : false;
  }
  if (name === "IFERROR" || name === "IFNA") {
    if (args.length < 2) return err("#VALUE!");
    const v = evalNode(args[0], ctx);
    if (isErr(v)) return evalNode(args[1], ctx);
    return v;
  }
  const vals = valuesOf(args, ctx);
  const firstErr = vals.find((v) => isErr(v));
  switch (name) {
    case "SUM": {
      if (firstErr) return firstErr;
      return vals.reduce((a: number, v) => a + (typeof v === "number" ? v : isRange(v) ? 0 : 0), 0);
    }
    case "AVERAGE": {
      if (firstErr) return firstErr;
      const nums = vals.filter((v): v is number => typeof v === "number");
      return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : err("#DIV/0!");
    }
    case "COUNT": {
      if (firstErr) return firstErr;
      return vals.filter((v) => typeof v === "number").length;
    }
    case "COUNTA": {
      if (firstErr) return firstErr;
      return vals.filter((v) => v !== null && v !== "").length;
    }
    case "MIN": {
      if (firstErr) return firstErr;
      const nums = vals.filter((v): v is number => typeof v === "number");
      return nums.length ? Math.min(...nums) : 0;
    }
    case "MAX": {
      if (firstErr) return firstErr;
      const nums = vals.filter((v): v is number => typeof v === "number");
      return nums.length ? Math.max(...nums) : 0;
    }
    case "PRODUCT": {
      if (firstErr) return firstErr;
      const nums = vals.filter((v): v is number => typeof v === "number");
      return nums.reduce((a, b) => a * b, 1);
    }
    case "MEDIAN": {
      if (firstErr) return firstErr;
      const nums = vals.filter((v): v is number => typeof v === "number").sort((a, b) => a - b);
      if (!nums.length) return err("#NUM!");
      const m = Math.floor(nums.length / 2);
      return nums.length % 2 ? nums[m] : (nums[m - 1] + nums[m]) / 2;
    }
    case "AND": {
      if (firstErr) return firstErr;
      return vals.filter((v) => v !== null).every((v) => toBool(v));
    }
    case "OR": {
      if (firstErr) return firstErr;
      return vals.filter((v) => v !== null).some((v) => toBool(v));
    }
    case "NOT": {
      if (firstErr) return firstErr;
      return !toBool(vals[0] ?? false);
    }
    case "SUMIF":
    case "AVERAGEIF":
    case "COUNTIF": {
      if (args.length < 2) return err("#VALUE!");
      const rg = evalNode(args[0], ctx);
      const crit = evalNode(args[1], ctx);
      if (isErr(rg)) return rg;
      if (isErr(crit)) return crit;
      const range = isRange(rg)
        ? rg
        : { kind: "range" as const, sheet: ctx.currentSheet, r1: 0, c1: 0, r2: -1, c2: -1 };
      const sumRange = name !== "COUNTIF" && args[2] ? evalNode(args[2], ctx) : rg;
      const baseVals = isRange(rg) ? rangeValues(rg, ctx) : [rg];
      const sumVals = isRange(sumRange) ? rangeValues(sumRange, ctx) : baseVals;
      let count = 0;
      let total = 0;
      let numCount = 0;
      for (let i = 0; i < baseVals.length; i += 1) {
        if (!matchCriteria(baseVals[i], crit)) continue;
        count += 1;
        if (name !== "COUNTIF") {
          const sv = sumVals[i];
          if (typeof sv === "number") {
            total += sv;
            numCount += 1;
          }
        }
      }
      if (name === "COUNTIF") return count;
      if (name === "AVERAGEIF") return numCount ? total / numCount : err("#DIV/0!");
      void range;
      return total;
    }
    case "ROUND":
    case "ROUNDUP":
    case "ROUNDDOWN": {
      if (args.length < 2) return err("#VALUE!");
      const x = numericArg(args[0], ctx);
      const d = numericArg(args[1], ctx);
      if (isErr(x)) return x;
      if (isErr(d)) return d;
      const digits = Math.trunc(d);
      if (name === "ROUND") {
        const f = Math.pow(10, digits);
        return Math.round((x + Number.EPSILON) * f) / f;
      }
      const f = Math.pow(10, digits);
      const v = x * f;
      return (name === "ROUNDUP" ? (v >= 0 ? Math.ceil(v) : Math.floor(v)) : v >= 0 ? Math.floor(v) : Math.ceil(v)) / f;
    }
    case "ABS":
    case "INT":
    case "SQRT": {
      const x = numericArg(args[0], ctx);
      if (isErr(x)) return x;
      if (name === "ABS") return Math.abs(x);
      if (name === "INT") return Math.floor(x);
      if (x < 0) return err("#NUM!");
      return Math.sqrt(x);
    }
    case "POWER":
    case "MOD": {
      if (args.length < 2) return err("#VALUE!");
      const x = numericArg(args[0], ctx);
      const y = numericArg(args[1], ctx);
      if (isErr(x)) return x;
      if (isErr(y)) return y;
      if (name === "POWER") return Math.pow(x, y);
      if (y === 0) return err("#DIV/0!");
      return x - y * Math.floor(x / y);
    }
    case "LEN":
      return toText(vals[0] ?? "").length;
    case "UPPER":
      return toText(vals[0] ?? "").toUpperCase();
    case "LOWER":
      return toText(vals[0] ?? "").toLowerCase();
    case "TRIM":
      return toText(vals[0] ?? "").trim().replace(/\s+/g, " ");
    case "LEFT": {
      const n = args[1] ? numericArg(args[1], ctx) : 1;
      if (isErr(n)) return n;
      return toText(vals[0] ?? "").slice(0, Math.max(0, Math.trunc(n)));
    }
    case "RIGHT": {
      const n = args[1] ? numericArg(args[1], ctx) : 1;
      if (isErr(n)) return n;
      const s = toText(vals[0] ?? "");
      const k = Math.max(0, Math.trunc(n));
      return k === 0 ? "" : s.slice(-k);
    }
    case "MID": {
      if (args.length < 3) return err("#VALUE!");
      const s = toText(vals[0] ?? "");
      const start = numericArg(args[1], ctx);
      const len = numericArg(args[2], ctx);
      if (isErr(start)) return start;
      if (isErr(len)) return len;
      return s.slice(Math.max(0, Math.trunc(start) - 1), Math.max(0, Math.trunc(start) - 1) + Math.max(0, Math.trunc(len)));
    }
    case "CONCATENATE":
    case "CONCAT":
      return vals.map((v) => toText(v)).join("");
    case "TODAY": {
      const now = new Date();
      return dateToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate());
    }
    case "NOW": {
      const now = new Date();
      const day = dateToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate());
      return day + (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86400;
    }
    default:
      return err("#NAME?");
  }
}

/* ---------- 日期与数字格式 ---------- */

const MS_DAY = 86400000;

export function dateToSerial(y: number, m: number, d: number): number {
  const utc = Date.UTC(y, m - 1, d);
  const serial = Math.floor(utc / MS_DAY) + 25569;
  // Excel 1900 闰年 bug：1900-03-01 之前的日期需要 +1 偏移
  return serial < 60 ? serial + 1 : serial;
}

export function serialToDateParts(serial: number): [number, number, number, number, number, number] {
  const whole = Math.floor(serial);
  const frac = serial - Math.floor(serial);
  const days = whole < 60 ? whole - 25568 : whole - 25569;
  const dt = new Date(days * MS_DAY);
  let secs = Math.round(Math.min(Math.max(frac, 0), 0.999999) * 86400);
  if (secs >= 86400) secs = 86399;
  const h = Math.floor(secs / 3600);
  const mi = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return [dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), h, mi, s];
}

function splitSections(code: string): string[] {
  const out: string[] = [];
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ";" && !inQuote) {
      out.push(code.slice(start, i));
      start = i + 1;
    }
  }
  out.push(code.slice(start));
  return out;
}

function cleanCode(code: string): string {
  let raw = "";
  let inQuote = false;
  for (const ch of code) {
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote) raw += ch.toLowerCase();
  }
  let out = "";
  let buf = "";
  let inBr = false;
  for (const ch of raw) {
    if (ch === "[") {
      inBr = true;
      buf = "";
    } else if (ch === "]") {
      if (["h", "hh", "m", "mm", "s", "ss"].includes(buf)) out += buf;
      inBr = false;
    } else if (inBr) {
      buf += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

export function formatHasDate(code: string | undefined): boolean {
  if (!code) return false;
  const cleaned = cleanCode(code);
  if (cleaned.includes("y") || cleaned.includes("d") || cleaned.includes("h") || cleaned.includes("s")) return true;
  return cleaned.includes("m") && !cleaned.includes("0") && !cleaned.includes("#");
}

function pad(n: number, len = 2): string {
  return String(n).padStart(len, "0");
}

export function formatDate(serial: number, code: string): string {
  const [y, mo, d, h, mi, s] = serialToDateParts(serial);
  const clean = cleanCode(code);
  const hasY = clean.includes("y");
  const hasD = clean.includes("d");
  const hasH = clean.includes("h");
  const hasS = clean.includes("s");
  const hasAmPm = code.toLowerCase().includes("am/pm");
  const hasCn = code.includes("年") || code.includes("月") || code.includes("日");
  const hasM = clean.includes("m");
  const datePart = hasY || hasD || (hasM && !hasH && !hasS && !hasAmPm);

  if (datePart && (hasH || hasS)) {
    const base = hasY ? `${pad(y, 4)}-${pad(mo)}-${pad(d)}` : `${pad(mo)}-${pad(d)}`;
    const t = hasS ? `${pad(h)}:${pad(mi)}:${pad(s)}` : `${pad(h)}:${pad(mi)}`;
    return `${base} ${t}`;
  }
  if (!datePart) {
    let t = hasS ? `${pad(h)}:${pad(mi)}:${pad(s)}` : `${pad(h)}:${pad(mi)}`;
    if (hasAmPm) {
      const h12 = h >= 12 ? (h === 12 ? 12 : h - 12) : h === 0 ? 12 : h;
      const ap = h >= 12 ? "PM" : "AM";
      t = hasS ? `${h12}:${pad(mi)}:${pad(s)} ${ap}` : `${h12}:${pad(mi)} ${ap}`;
    }
    return t;
  }
  if (hasCn) {
    return hasY ? `${y}年${mo}月${d}日` : `${mo}月${d}日`;
  }
  if (hasY && hasM) return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`;
  if (hasM && hasD) return `${pad(mo)}-${pad(d)}`;
  if (hasY) return pad(y, 4);
  if (hasM) return pad(mo);
  return `${pad(y, 4)}-${pad(mo)}-${pad(d)}`;
}

export function formatGeneral(v: number): string {
  if (!Number.isFinite(v)) return "#NUM!";
  if (v === 0) return "0";
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
  if (Math.abs(v) >= 1e11 || Math.abs(v) < 1e-6) return v.toExponential();
  let s = v.toFixed(10);
  if (s.includes(".")) {
    s = s.replace(/0+$/, "").replace(/\.$/, "");
  }
  return s;
}

function groupThousands(s: string): string {
  const dot = s.indexOf(".");
  const intPart = dot >= 0 ? s.slice(0, dot) : s;
  const frac = dot >= 0 ? s.slice(dot) : "";
  let out = "";
  for (let i = 0; i < intPart.length; i += 1) {
    if (i > 0 && (intPart.length - i) % 3 === 0) out += ",";
    out += intPart[i];
  }
  return out + frac;
}

function formatScientific(val: number, decimals: number, neg: boolean): string {
  const raw = val.toExponential(Math.min(8, decimals));
  const [mantRaw, expRaw] = raw.split("e");
  const exp = parseInt(expRaw ?? "0", 10) || 0;
  const sign = exp < 0 ? "-" : "+";
  const body = `${mantRaw}E${sign}${pad(Math.abs(exp))}`;
  return neg ? `-${body}` : body;
}

export function formatNumeric(v: number, code: string | undefined): string {
  const trimmed = (code ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "general" || trimmed === "@") return formatGeneral(v);
  const sections = splitSections(code as string);
  let sec = sections[0];
  let abs = Math.abs(v);
  let neg = v < 0;
  let paren = false;
  if (v === 0 && sections.length >= 3 && sections[2].trim() !== "") {
    sec = sections[2];
    neg = false;
  } else if (v < 0 && sections.length >= 2 && sections[1].trim() !== "") {
    sec = sections[1];
    abs = -v;
    neg = true;
    paren = true;
  }
  if (!sec.trim()) return "";
  if (sec.trim().toLowerCase() === "general" || sec.trim() === "@") return formatGeneral(v);
  if (sec.includes("?")) return formatGeneral(v);

  let inQ = false;
  let pct = 0;
  let hasE = false;
  for (const ch of sec) {
    if (ch === '"') inQ = !inQ;
    else if (!inQ) {
      if (ch === "%") pct += 1;
      if (ch === "E" || ch === "e") hasE = true;
    }
  }
  let val = abs;
  for (let i = 0; i < pct; i += 1) val *= 100;
  if (hasE) return formatScientific(val, 2, neg);

  let prefix = "";
  const cur = sec.indexOf("[$");
  if (cur >= 0) {
    const rest = sec.slice(cur + 2);
    const endDash = rest.indexOf("-");
    const endBr = rest.indexOf("]");
    let end = rest.length;
    if (endDash >= 0) end = Math.min(end, endDash);
    if (endBr >= 0) end = Math.min(end, endBr);
    prefix = rest.slice(0, end);
  }
  if (!prefix) {
    for (const sym of ["¥", "￥", "$", "€", "£"]) {
      if (sec.includes(sym)) {
        prefix = sym;
        break;
      }
    }
  }
  let pattern = "";
  inQ = false;
  for (const ch of sec) {
    if (ch === '"') {
      inQ = !inQ;
      continue;
    }
    if (!inQ) pattern += ch;
  }
  let decimals = 0;
  let trimZero = true;
  const dp = pattern.lastIndexOf(".");
  if (dp >= 0) {
    for (const ch of pattern.slice(dp + 1)) {
      if (ch === "0" || ch === "#" || ch === "?") {
        decimals += 1;
        if (ch === "0") trimZero = false;
      } else break;
    }
  }
  const grouping = pattern.includes(",");
  let s = val.toFixed(Math.min(10, decimals));
  if (trimZero && decimals > 0 && s.includes(".")) {
    s = s.replace(/0+$/, "").replace(/\.$/, "");
  }
  if (grouping) s = groupThousands(s);
  const core = `${prefix}${s}${"%".repeat(pct)}`;
  if (neg) return paren && sec.includes("(") && sec.includes(")") ? `(${core})` : `-${core}`;
  return core;
}

export interface FormattedCell {
  text: string;
  kind: "text" | "number" | "date" | "bool" | "error";
  rawNumber?: number;
}

export function formatValueForCell(v: XlsxValue, style?: XlsxStyle): FormattedCell {
  if (isErr(v)) return { text: v.err, kind: "error" };
  if (v === null) return { text: "", kind: "text" };
  if (typeof v === "boolean") return { text: v ? "TRUE" : "FALSE", kind: "bool" };
  if (typeof v === "string") return { text: v, kind: "text" };
  if (isRange(v)) return { text: "", kind: "text" };
  const code = style?.numFmt;
  if (formatHasDate(code)) {
    return { text: formatDate(v, code as string), kind: "date", rawNumber: v };
  }
  return { text: formatNumeric(v, code), kind: "number", rawNumber: v };
}

/** 把公式求值结果转为写回后端使用的缓存结果 */
export function toFormulaResult(v: XlsxValue): {
  kind: "number" | "text" | "bool" | "error" | "blank";
  number?: number;
  text?: string;
  bool?: boolean;
} {
  if (isErr(v)) return { kind: "error", text: v.err };
  if (v === null) return { kind: "blank" };
  if (typeof v === "boolean") return { kind: "bool", bool: v };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { kind: "error", text: "#NUM!" };
    return { kind: "number", number: v };
  }
  if (isRange(v)) return { kind: "blank" };
  return { kind: "text", text: v };
}

/** 对加载到内存中的所有工作表重新计算公式单元格，返回是否有改动 */
export function recalcSheets(
  sheets: Map<number, XlsxSheet>,
  info: { sheets: { name: string }[] },
): boolean {
  const byName = new Map<string, XlsxSheet>();
  for (const sh of sheets.values()) byName.set(sh.name, sh);
  const cache = new Map<string, XlsxValue>();
  let changed = false;
  for (const [idx, sh] of sheets) {
    for (const row of sh.rows) {
      for (const cell of row.cells) {
        if (!cell.formula) {
          // 普通数字/日期单元格：数字格式变化后需要重排文本
          if ((cell.kind === "number" || cell.kind === "date") && cell.rawNumber !== undefined) {
            const fmt = formatValueForCell(cell.rawNumber, cell.style);
            if (cell.text !== fmt.text || cell.kind !== fmt.kind || cell.rawNumber !== fmt.rawNumber) {
              cell.text = fmt.text;
              cell.kind = fmt.kind;
              if (fmt.rawNumber !== undefined) cell.rawNumber = fmt.rawNumber;
              else delete cell.rawNumber;
              changed = true;
            }
          }
          continue;
        }
        const ctx: EvalContext = {
          currentSheet: sh.name,
          getSheet: (name) => byName.get(name) ?? (name === info.sheets[idx]?.name ? sh : undefined),
          cache,
          visiting: new Set(),
        };
        const key = cellKey(sh.name, row.r, cell.c);
        ctx.visiting.add(key);
        let val: XlsxValue;
        try {
          val = evalFormula(cell.formula, ctx);
        } catch {
          val = err("#VALUE!");
        }
        ctx.visiting.delete(key);
        cache.set(key, val);
        const formatted = formatValueForCell(val, cell.style);
        // 尚未支持的新函数（#NAME?）若原单元格有缓存结果，保留原缓存更稳妥
        if (
          formatted.kind === "error" &&
          formatted.text === "#NAME?" &&
          cell.text &&
          cell.text !== "#NAME?" &&
          cell.kind !== "error"
        ) {
          continue;
        }
        if (cell.text !== formatted.text || cell.kind !== formatted.kind || cell.rawNumber !== formatted.rawNumber) {
          cell.text = formatted.text;
          cell.kind = formatted.kind;
          if (formatted.rawNumber !== undefined) cell.rawNumber = formatted.rawNumber;
          else delete cell.rawNumber;
          changed = true;
        }
      }
    }
  }
  return changed;
}