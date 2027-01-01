import { ChangeDetectorRef, Component, ElementRef, ViewChild } from '@angular/core';

interface ChatMessage { role: 'user' | 'assistant'; content: string; }
type Provider = 'ollama' | 'openai';

@Component({
  selector: 'app-root',
  standalone: true,
  template: `
    <main class="page">
      <header class="topbar">
        <div class="heading"><h1>聊天</h1><p>{{ provider === 'ollama' ? 'Ollama · qwen3:4b' : 'OpenAI · ' + openaiModel }}</p></div>
        <div class="actions">
          <div class="mode-switch" role="group" aria-label="选择聊天模式">
            <button type="button" [class.selected]="provider === 'ollama'" (click)="selectProvider('ollama')">本地千问</button>
            <button type="button" [class.selected]="provider === 'openai'" (click)="selectProvider('openai')">GPT</button>
          </div>
          <span class="status" [class.online]="activeAvailable" [class.offline]="deploymentLoaded && !activeAvailable"><i></i>{{ statusText }}</span>
          <button class="new-button" type="button" (click)="newChat()">新建对话</button>
        </div>
      </header>

      <section class="chat" #chat aria-label="聊天消息">
        @if (messages.length === 0) {
          <div class="empty"><h2>有什么想聊的？</h2><p>对话仅在当前页面保留，刷新后会清空。</p></div>
        } @else {
          <div class="messages">
            @for (message of messages; track $index) {
              <article class="message" [class.user]="message.role === 'user'" [class.assistant]="message.role === 'assistant'">
                <div class="role-label">{{ message.role === 'user' ? '你' : assistantName }}</div>
                <div class="content">{{ message.content }}@if (busy && $last && message.role === 'assistant') {<span class="cursor"></span>}</div>
              </article>
            }
          </div>
        }
      </section>

      <footer class="composer-area">
        <form class="composer" (submit)="submit($event)">
          <textarea #input rows="1" maxlength="12000" aria-label="输入消息" placeholder="输入消息…" [value]="draft" (input)="onInput($event)" (keydown)="onKeydown($event)" (compositionstart)="composing = true" (compositionend)="composing = false"></textarea>
          <div class="composer-bottom"><span>Enter 发送 · Shift + Enter 换行</span>
            @if (busy) {<button class="stop" type="button" (click)="stop()">停止生成</button>}
            @else {<button class="send" type="submit" [disabled]="!draft.trim()">发送 <span>↑</span></button>}
          </div>
        </form>
        <p class="footnote">{{ provider === 'openai' ? 'GPT 模式会将此对话发送至 OpenAI。' : '本地模型生成的内容可能有误，请自行核对重要信息。' }}</p>
      </footer>
    </main>
  `,
  styleUrl: './app.component.css',
})
export class AppComponent {
  @ViewChild('chat') private chatElement?: ElementRef<HTMLElement>;
  @ViewChild('input') private inputElement?: ElementRef<HTMLTextAreaElement>;
  provider: Provider = 'ollama';
  readonly histories: Record<Provider, ChatMessage[]> = { ollama: [], openai: [] };
  draft = '';
  busy = false;
  localAvailable = false;
  localTransport: 'local' | 'vpc-service' = 'local';
  localBridgeConfigured = false;
  openaiConfigured = false;
  openaiModel = 'gpt-6-luna';
  statusText = '正在检查…';
  deploymentLoaded = false;
  composing = false;
  private controller?: AbortController;

  get messages(): ChatMessage[] { return this.histories[this.provider]; }
  get activeAvailable(): boolean { return this.provider === 'ollama' ? this.localAvailable : this.openaiConfigured; }
  get assistantName(): string { return this.provider === 'ollama' ? 'Qwen' : 'GPT'; }

  constructor(private readonly changeDetector: ChangeDetectorRef) {
    void this.refreshStatus();
    window.setInterval(() => void this.refreshStatus(), 20_000);
  }

  newChat(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.busy = false;
    this.histories[this.provider] = [];
    this.draft = '';
    this.changeDetector.markForCheck();
    queueMicrotask(() => this.inputElement?.nativeElement.focus());
  }

  selectProvider(provider: Provider): void {
    if (provider === this.provider) return;
    this.controller?.abort();
    this.controller = undefined;
    this.busy = false;
    this.provider = provider;
    this.draft = '';
    this.updateStatusText();
    this.changeDetector.markForCheck();
    queueMicrotask(() => this.inputElement?.nativeElement.focus());
  }

  onInput(event: Event): void {
    const input = event.target as HTMLTextAreaElement;
    this.draft = input.value;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !this.composing && event.keyCode !== 229) {
      event.preventDefault();
      if (!this.busy) void this.send();
    }
  }

  submit(event: Event): void { event.preventDefault(); void this.send(); }

  stop(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.busy = false;
  }

  private async send(): Promise<void> {
    const content = this.draft.trim();
    if (!content || this.busy) return;
    const provider = this.provider;
    this.histories[provider] = [...this.messages, { role: 'user', content }, { role: 'assistant', content: '' }];
    this.draft = '';
    if (this.inputElement) {
      this.inputElement.nativeElement.value = '';
      this.inputElement.nativeElement.style.height = 'auto';
    }
    const conversation = this.histories[provider];
    const assistant = conversation[conversation.length - 1];
    const history = this.contextFor(this.messages.slice(0, -1));
    const controller = new AbortController();
    this.controller = controller;
    this.busy = true;
    this.changeDetector.markForCheck();
    this.scrollDown();
    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, messages: history }),
        signal: controller.signal,
      });
      if (!response.ok) {
        let detail = `请求失败（${response.status}）`;
        try { detail = (await response.json()).error || detail; } catch { /* retain status */ }
        throw new Error(detail);
      }
      if (!response.body) throw new Error('浏览器无法读取流式响应');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      while (true) {
        const { done, value } = await reader.read();
        pending += decoder.decode(value || new Uint8Array(), { stream: !done });
        const lines = pending.split('\n');
        pending = lines.pop() || '';
        for (const line of lines) this.readChunk(line, assistant);
        if (done) break;
      }
      if (pending.trim()) this.readChunk(pending, assistant);
      if (!assistant.content && !controller.signal.aborted) assistant.content = '模型没有返回文字内容。';
    } catch (error) {
      if ((error as Error).name !== 'AbortError') assistant.content = `连接出现问题：${(error as Error).message}`;
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
        this.busy = false;
      }
      this.changeDetector.markForCheck();
      this.scrollDown();
    }
  }

  private readChunk(line: string, assistant: ChatMessage): void {
    if (!line.trim()) return;
    try {
      const item = JSON.parse(line);
      if (item.error) throw new Error(item.error);
      const content = item.message?.content;
      if (typeof content === 'string') assistant.content += content;
      this.changeDetector.markForCheck();
      this.scrollDown();
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
  }

  private contextFor(messages: ChatMessage[]): ChatMessage[] {
    const context: ChatMessage[] = [];
    const encoder = new TextEncoder();
    const usable = messages.filter((message) => message.role !== 'assistant' || message.content.trim().length > 0);
    for (let index = usable.length - 1; index >= 0 && context.length < 40; index--) {
      const source = usable[index];
      const message = { role: source.role, content: source.content.slice(0, 12_000) };
      const candidate = [message, ...context];
      if (encoder.encode(JSON.stringify({ messages: candidate })).length > 88 * 1024) {
        if (context.length) break;
        continue;
      }
      context.unshift(message);
    }
    return context;
  }

  private async refreshStatus(): Promise<void> {
    try {
      const response = await fetch('/api/status', { cache: 'no-store' });
      const data = await response.json();
      if (!this.deploymentLoaded && data.deployment === 'cloud') this.provider = 'openai';
      this.localAvailable = Boolean(response.ok && (data.providers?.ollama?.available ?? data.available));
      this.localTransport = data.providers?.ollama?.transport === 'vpc-service' ? 'vpc-service' : 'local';
      this.localBridgeConfigured = Boolean(data.providers?.ollama?.bridge_configured);
      this.openaiConfigured = Boolean(response.ok && data.providers?.openai?.configured);
      this.openaiModel = data.providers?.openai?.model || 'gpt-6-luna';
      this.deploymentLoaded = true;
      this.updateStatusText();
      this.changeDetector.markForCheck();
    } catch {
      this.localAvailable = false;
      this.localTransport = 'local';
      this.localBridgeConfigured = false;
      this.openaiConfigured = false;
      this.updateStatusText();
      this.changeDetector.markForCheck();
    }
  }

  private updateStatusText(): void {
    if (this.provider === 'ollama' && this.localTransport === 'vpc-service') {
      this.statusText = !this.localBridgeConfigured ? '家中连接未配置' : this.localAvailable ? '家中本地千问在线' : '家中本地千问离线';
    }
    else if (this.provider === 'ollama') this.statusText = this.localAvailable ? '本地模型在线' : '本地模型未连接';
    else this.statusText = this.openaiConfigured ? '已配置 · 将发送至 OpenAI' : '需配置 API key';
  }

  private scrollDown(): void { requestAnimationFrame(() => { const element = this.chatElement?.nativeElement; if (element) element.scrollTop = element.scrollHeight; }); }
}
