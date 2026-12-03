import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { matchesHistory, type HistoryQuery, type HistoryPage } from '../shared/protocol';
import { join } from 'node:path';
import type { Attachment, ChatMessage } from '../shared/protocol';
import type { RetentionDays } from '../shared/settings';

/**
 * Histórico das conversas, no disco do host.
 *
 * O host é dono da sala, então é ele quem guarda — ninguém mais acumula
 * gigabytes de imagem dos outros. Quem entra recebe as últimas mensagens.
 *
 * Formato: um JSON por linha (`messages.jsonl`). Mandar uma mensagem vira um
 * append de uma linha, sem reescrever nada. Só a limpeza por retenção reescreve
 * o arquivo inteiro, e ela roda de hora em hora, não a cada mensagem.
 *
 * Imagens ficam como arquivo em `attachments/`; no JSONL vai só o descritor.
 * Guardar base64 dentro do JSONL inflaria o arquivo em 33% e tornaria a leitura
 * do histórico lenta mesmo quando ninguém quer ver as fotos.
 */

export interface ConversationSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** Espaço ocupado pelas imagens, em bytes. */
  attachmentBytes: number;
}

interface Meta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

/** Teto do pacote de histórico enviado a quem entra (imagens dominam o tamanho). */
const HISTORY_BUDGET_BYTES = 8 * 1024 * 1024;
const HISTORY_READ_BYTES = 64 * 1024;

let current: { meta: Meta; dir: string } | null = null;

function rootDir(): string {
  return join(app.getPath('userData'), 'conversations');
}

function conversationDir(id: string): string {
  return join(rootDir(), id);
}

// ---------------------------------------------------------------------------
// Conversas
// ---------------------------------------------------------------------------

function* listMetadata(): Generator<Meta> {
  const root = rootDir();
  if (!existsSync(root)) return;

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = readMeta(entry.name);
    if (meta?.id === entry.name) yield meta;
  }
}

export function listConversations(): ConversationSummary[] {
  const summaries: ConversationSummary[] = [];
  for (const meta of listMetadata()) {
    const dir = conversationDir(meta.id);
    const messageCount = countLines(join(dir, 'messages.jsonl'));
    if (messageCount === 0) continue;
    summaries.push({
      ...meta,
      messageCount,
      attachmentBytes: directorySize(join(dir, 'attachments')),
    });
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Abre uma conversa existente ou cria uma nova. */
export function openConversation(options: { id?: string; name?: string }): void {
  const id = options.id && existsSync(conversationDir(options.id)) ? options.id : randomUUID();
  const dir = conversationDir(id);
  mkdirSync(join(dir, 'attachments'), { recursive: true });

  const meta: Meta = readMeta(id) ?? {
    id,
    name: options.name?.trim() || defaultName(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (options.name?.trim()) meta.name = options.name.trim();

  current = { meta, dir };
  writeMeta(meta);
}

export function closeConversation(): void {
  current = null;
}

export function currentConversationId(): string | null {
  return current?.meta.id ?? null;
}

export function deleteConversation(id: string): void {
  if (current?.meta.id === id) current = null;
  rmSync(conversationDir(id), { recursive: true, force: true });
}

/** Apaga as mensagens mas mantém a conversa (e o nome dela). */
export function clearMessages(id: string): void {
  const dir = conversationDir(id);
  if (!existsSync(dir)) return;
  writeFileSync(join(dir, 'messages.jsonl'), '', 'utf-8');
  rmSync(join(dir, 'attachments'), { recursive: true, force: true });
  mkdirSync(join(dir, 'attachments'), { recursive: true });
}

/**
 * Descarta conversas que ninguém abre há muito tempo. A conversa em uso nunca
 * é candidata, mesmo que a data de atualização esteja velha.
 *
 * Devolve os nomes das que saíram, para poder registrar o que aconteceu.
 */
/**
 * Remove conversas sem nenhuma mensagem. Toda vez que alguém cria um servidor e
 * não conversa, sobra uma pasta vazia — sem isso a lista de "restaurar" enche
 * de entradas que não têm nada dentro. Apagar aqui não perde nada por definição.
 */
export function pruneEmptyConversations(): number {
  let removed = 0;
  for (const conversation of listMetadata()) {
    if (conversation.id === current?.meta.id) continue;
    const path = join(conversationDir(conversation.id), 'messages.jsonl');
    try {
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0) continue;
    } catch {
      continue; // Um arquivo inacessível não é uma conversa vazia.
    }
    deleteConversation(conversation.id);
    removed += 1;
  }
  return removed;
}

export function pruneConversations(retentionDays: RetentionDays): string[] {
  if (retentionDays < 0) return [];

  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const removed: string[] = [];

  for (const conversation of listMetadata()) {
    if (conversation.id === current?.meta.id) continue;
    if (conversation.updatedAt >= cutoff) continue;
    deleteConversation(conversation.id);
    removed.push(conversation.name);
  }

  return removed;
}

// ---------------------------------------------------------------------------
// Mensagens
// ---------------------------------------------------------------------------

/**
 * Grava a mensagem. Se vier imagem, o base64 é salvo como arquivo e a mensagem
 * guarda só o descritor — a versão devolvida mantém o `dataUrl` para o host
 * exibir na hora, sem reler do disco.
 */
export function appendMessage(message: ChatMessage): ChatMessage {
  if (!current) return message;

  let stored = message;
  if (message.attachment?.dataUrl) {
    const saved = saveAttachment(message.attachment);
    // No disco fica sem o base64; em memória segue com ele.
    stored = { ...message, attachment: { ...saved } };
  }

  try {
    appendFileSync(join(current.dir, 'messages.jsonl'), `${JSON.stringify(stored)}\n`, 'utf-8');
    current.meta.updatedAt = Date.now();
    writeMeta(current.meta);
  } catch (error) {
    console.error('[only] não deu para salvar a mensagem', error);
  }

  return message;
}

/**
 * Últimas mensagens para quem acabou de entrar. As imagens entram embutidas do
 * mais novo para o mais antigo até estourar o orçamento — assim uma conversa
 * cheia de fotos não vira um pacote de 200 MB no `join`.
 */
export function recentMessages(limit: number): ChatMessage[] {
  if (!current || limit <= 0) return [];

  const messages: ChatMessage[] = [];
  let budget = HISTORY_BUDGET_BYTES;

  for (const message of readNewestMessages(current.dir)) {
    const attachment = message.attachment;
    if (attachment) {
      const dataUrl = attachment.size <= budget ? readAttachment(attachment) : null;
      if (dataUrl) budget -= attachment.size;
      message.attachment = { ...attachment, dataUrl: dataUrl ?? undefined };
    }

    messages.push(message);
    if (messages.length >= limit) break;
  }

  return messages.reverse();
}

export async function searchConversation(query: HistoryQuery, since: number, firstId?: string | null): Promise<HistoryPage> {
  const page: HistoryPage = { messages: [], since };
  const conversation = current;
  if (!conversation) return page;
  const input = createReadStream(join(conversation.dir, 'messages.jsonl'), { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let reachedBoundary = firstId === undefined;
  let found = false;
  let after = 0;
  try {
    for await (const line of lines) {
      if (current !== conversation) return { messages: [], since };
      const message = parseMessage(line);
      if (!message || message.ts < since) continue;
      if (message.ts === since && !reachedBoundary) {
        if (message.id !== firstId) continue;
        reachedBoundary = true;
      }
      if (query.anchor) {
        if (!found && page.messages.length === 10 && message.id !== query.anchor) page.messages.shift();
        page.messages.push(message);
        if (found && ++after === 10) break;
        if (message.id === query.anchor) found = true;
      } else if (matchesHistory(message, query.text)) {
        if (page.messages.length === 60) page.messages.shift();
        page.messages.push(message);
      }
    }
    if (query.anchor && !found) page.messages = [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally { lines.close(); input.destroy(); }
  return page;
}

/** Imagem cheia de uma mensagem específica, para carregar sob demanda. */
export function attachmentDataUrl(messageId: string): string | null {
  if (!current) return null;
  for (const message of readNewestMessages(current.dir)) {
    if (message.id === messageId) return message.attachment ? readAttachment(message.attachment) : null;
  }
  return null;
}

/**
 * Aplica a retenção: descarta mensagens antigas e as imagens que ficaram sem
 * dono. Devolve quantas mensagens saíram.
 */
export function pruneMessages(retentionDays: RetentionDays): number {
  if (!current || retentionDays < 0) return 0;

  const messages = readAllMessages();
  if (retentionDays === 0) {
    // "Não salvar" também significa não deixar rastro do que já foi salvo.
    clearMessages(current.meta.id);
    return messages.length;
  }

  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const kept = messages.filter((message) => message.ts >= cutoff);
  if (kept.length === messages.length) return 0;

  try {
    writeFileSync(
      join(current.dir, 'messages.jsonl'),
      kept.map((message) => `${JSON.stringify(message)}\n`).join(''),
      'utf-8',
    );
    removeOrphanAttachments(kept);
  } catch (error) {
    console.error('[only] não deu para aplicar a retenção', error);
    return 0;
  }

  return messages.length - kept.length;
}

// ---------------------------------------------------------------------------
// Disco
// ---------------------------------------------------------------------------

/** Lê do fim para o início, juntando os bytes da linha antes de decodificar UTF-8. */
function* readNewestMessages(dir: string): Generator<ChatMessage> {
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, 'messages.jsonl'), 'r');
    let position = fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(HISTORY_READ_BYTES);
    const empty = Buffer.alloc(0);
    let carry = empty;

    while (position > 0) {
      const size = Math.min(position, buffer.length);
      position -= size;
      const chunk = buffer.subarray(0, readSync(fd, buffer, 0, size, position));
      let end = chunk.length;

      for (let newline = chunk.lastIndexOf(10); newline >= 0; newline = chunk.lastIndexOf(10, end - 1)) {
        const part = chunk.subarray(newline + 1, end);
        const line = carry.length ? Buffer.concat([part, carry]) : part;
        const message = parseMessage(line.toString('utf-8'));
        if (message) yield message;
        carry = empty;
        end = newline;
        if (end === 0) break;
      }

      if (end > 0) carry = Buffer.concat([chunk.subarray(0, end), carry]);
    }

    const first = parseMessage(carry.toString('utf-8'));
    if (first) yield first;
  } catch {
    // Sem arquivo ou com uma falha de leitura, o que já foi lido continua válido.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseMessage(line: string): ChatMessage | null {
  if (!line.trim()) return null;
  try {
    const message = JSON.parse(line) as ChatMessage | null;
    return message && typeof message.id === 'string' ? message : null;
  } catch {
    // Um append interrompido pode deixar a última linha incompleta.
    return null;
  }
}

function readAllMessages(): ChatMessage[] {
  if (!current) return [];
  try {
    const raw = readFileSync(join(current.dir, 'messages.jsonl'), 'utf-8');
    const messages: ChatMessage[] = [];
    for (const line of raw.split('\n')) {
      const message = parseMessage(line);
      if (message) messages.push(message);
    }
    return messages;
  } catch {
    return [];
  }
}

function saveAttachment(attachment: Attachment): Attachment {
  const { dataUrl, ...descriptor } = attachment;
  if (!current || !dataUrl) return descriptor;

  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const buffer = Buffer.from(base64, 'base64');
  try {
    writeFileSync(join(current.dir, 'attachments', fileName(descriptor)), buffer);
  } catch (error) {
    console.error('[only] não deu para salvar a imagem', error);
  }
  return { ...descriptor, size: buffer.byteLength };
}

function readAttachment(attachment: Attachment): string | null {
  if (!current) return null;
  try {
    const buffer = readFileSync(join(current.dir, 'attachments', fileName(attachment)));
    return `data:${attachment.mimeType};base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

function fileName(attachment: Pick<Attachment, 'id' | 'mimeType'>): string {
  const extension = attachment.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
  return `${attachment.id}.${extension}`;
}

function removeOrphanAttachments(kept: ChatMessage[]): void {
  if (!current) return;
  const alive = new Set(
    kept.filter((message) => message.attachment).map((message) => fileName(message.attachment!)),
  );

  const dir = join(current.dir, 'attachments');
  for (const entry of readdirSync(dir)) {
    if (!alive.has(entry)) rmSync(join(dir, entry), { force: true });
  }
}

function readMeta(id: string): Meta | null {
  try {
    return JSON.parse(readFileSync(join(conversationDir(id), 'meta.json'), 'utf-8')) as Meta;
  } catch {
    return null;
  }
}

function writeMeta(meta: Meta): void {
  try {
    writeFileSync(join(conversationDir(meta.id), 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  } catch (error) {
    console.error('[only] não deu para salvar os dados da conversa', error);
  }
}

function countLines(path: string): number {
  try {
    return readFileSync(path, 'utf-8').split('\n').filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function directorySize(path: string): number {
  try {
    return readdirSync(path).reduce((total, entry) => total + statSync(join(path, entry)).size, 0);
  } catch {
    return 0;
  }
}

/** Nome inicial legível: "Conversa de 17/08, 21:40". */
function defaultName(): string {
  const now = new Date();
  const date = now.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  const time = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  return `Conversa de ${date}, ${time}`;
}
