/**
 * StreamingMarkdownFilter — 字符级状态机，只做结构性过滤，不改写行内标记。
 *
 * 微信侧会渲染 markdown（粗体、斜体、删除线、代码、表格、列表），所以行内标记
 * 必须原样送出。旧实现会按"去掉标记是不是更好看"改写文本：`**粗体**` 保留、
 * 但 CJK 内容的 `*斜体*`/`***粗斜体***`/`_斜体_` 会被剥掉标记，强调因此整个
 * 消失，和 `**` 的处理也不一致。行内强调在 CJK 边界上的渲染问题
 *（`**“甲”**还是…` 里的 `**` 不生效）由 `src/shared/markdown-cjk.ts` 的
 * `fixCjkEmphasis` 在送出前统一修好，不需要在这一层动文本。
 *
 * 仍然过滤的（渲染器不支持，或由原生消息类型承载）：
 *   - 代码块 (```) — 原样通过
 *   - 水平线 (---, ***, ___) — 原样通过
 *   - H5/H6 标题 (##### ######) — 去 #，留内容
 *   - 图片 (![alt](url)) — 整段移除（图片走原生媒体消息）
 *
 * 流式友好：feed() 只输出可以确定的部分，flush() 在消息结束时输出剩余缓冲
 *（目前只为了不把 `![` 的前半个字符漏出去而缓冲）。
 */

export class StreamingMarkdownFilter {
  private buf = '';
  private fence = false;
  private sol = true;
  private inl: { type: string; acc: string } | null = null;

  /** 输入 delta 文本，返回过滤后的文本 */
  feed(delta: string): string {
    this.buf += delta;
    return this.pump(false);
  }

  /** 流结束，输出剩余缓冲 */
  flush(): string {
    return this.pump(true);
  }

  private pump(eof: boolean): string {
    let out = '';
    while (this.buf) {
      const sLen = this.buf.length;
      const sSol = this.sol;
      const sFence = this.fence;
      const sInl = this.inl;

      if (this.fence) out += this.pumpFence(eof);
      else if (this.inl) out += this.pumpInline(eof);
      else if (this.sol) out += this.pumpSOL(eof);
      else out += this.pumpBody(eof);

      // 没有进展就退出（缓冲区不足，等待更多输入）
      if (
        this.buf.length === sLen &&
        this.sol === sSol &&
        this.fence === sFence &&
        this.inl === sInl
      )
        break;
    }

    // 流结束时图片语法还没收尾：把已消费的 `![` 放回去，内容原样保留
    if (eof && this.inl) {
      const markers: Record<string, string> = { image: '![' };
      out += (markers[this.inl.type] ?? '') + this.inl.acc;
      this.inl = null;
    }
    return out;
  }

  // ── 代码块内：原样通过 ──
  private pumpFence(eof: boolean): string {
    if (this.sol) {
      if (this.buf.length < 3 && !eof) return '';
      if (this.buf.startsWith('```')) {
        const nl = this.buf.indexOf('\n', 3);
        if (nl !== -1) {
          this.fence = false;
          const line = this.buf.slice(0, nl + 1);
          this.buf = this.buf.slice(nl + 1);
          this.sol = true;
          return line;
        }
        if (eof) {
          this.fence = false;
          const r = this.buf;
          this.buf = '';
          return r;
        }
        return '';
      }
      this.sol = false;
    }
    const nl = this.buf.indexOf('\n');
    if (nl !== -1) {
      const chunk = this.buf.slice(0, nl + 1);
      this.buf = this.buf.slice(nl + 1);
      this.sol = true;
      return chunk;
    }
    const chunk = this.buf;
    this.buf = '';
    return chunk;
  }

  // ── 行首：检测并消费行首模式 ──
  private pumpSOL(eof: boolean): string {
    const b = this.buf;
    if (b[0] === '\n') {
      this.buf = b.slice(1);
      return '\n';
    }

    // 代码块开启 ```
    if (b[0] === '`') {
      if (b.length < 3 && !eof) return '';
      if (b.startsWith('```')) {
        const nl = b.indexOf('\n', 3);
        if (nl !== -1) {
          this.fence = true;
          const line = b.slice(0, nl + 1);
          this.buf = b.slice(nl + 1);
          this.sol = true;
          return line;
        }
        if (eof) {
          this.buf = '';
          return b;
        }
        return '';
      }
      this.sol = false;
      return '';
    }

    // H5/H6 标题 ##### ###### — 去 #
    if (b[0] === '#') {
      let n = 0;
      while (n < b.length && b[n] === '#') n++;
      if (n === b.length && !eof) return '';
      if (n >= 5 && n <= 6 && n < b.length && b[n] === ' ') {
        this.buf = b.slice(n + 1);
        this.sol = false;
        return '';
      }
      this.sol = false;
      return '';
    }

    // 缩进/其它行首字符：交给行内扫描，原样送出（缩进代码块也要靠它）
    this.sol = false;
    return '';
  }

  // ── 行内扫描：只挑出图片语法，其余原样通过 ──
  private pumpBody(eof: boolean): string {
    let i = 0;
    while (i < this.buf.length) {
      const c = this.buf[i];
      if (c === '\n') {
        const out = this.buf.slice(0, i + 1);
        this.buf = this.buf.slice(i + 1);
        this.sol = true;
        return out;
      }
      // 图片 ![ — 整段移除
      if (c === '!' && i + 1 < this.buf.length && this.buf[i + 1] === '[') {
        const out = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        this.inl = { type: 'image', acc: '' };
        return out;
      }
      i++;
    }
    // 行尾的 `!` 可能是 `![` 的前半个字符，留着等下一段输入
    const hold = !eof && this.buf.endsWith('!') ? 1 : 0;
    const out = this.buf.slice(0, this.buf.length - hold);
    this.buf = hold > 0 ? this.buf.slice(-hold) : '';
    return out;
  }

  // ── 图片语法累积：直到 `![alt](url)` 完整，整段丢弃 ──
  private pumpInline(_eof: boolean): string {
    if (!this.inl) return '';
    this.inl.acc += this.buf;
    this.buf = '';

    const cb = this.inl.acc.indexOf(']');
    if (cb === -1) return '';
    if (cb + 1 >= this.inl.acc.length) return '';
    if (this.inl.acc[cb + 1] !== '(') {
      // 不是图片语法（只是 `![` 文本）：原样放回
      const r = '![' + this.inl.acc.slice(0, cb + 1);
      this.buf = this.inl.acc.slice(cb + 1);
      this.inl = null;
      return r;
    }
    const cp = this.inl.acc.indexOf(')', cb + 2);
    if (cp === -1) return '';
    this.buf = this.inl.acc.slice(cp + 1);
    this.inl = null;
    return '';
  }
}
