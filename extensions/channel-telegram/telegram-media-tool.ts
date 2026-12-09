/**
 * Telegram media send tool — allows the agent to send images/files to a Telegram chat.
 *
 * Uses grammY's InputFile to send local files directly via the Telegram Bot API.
 */

import { readMediaBuffer, resolveMediaPath } from '../../src/channel/media-source.js';
import { Type } from 'typebox';
import type { AgentTool } from '../../src/pi-mono/agent/types.js';
import { InputFile } from 'grammy';
import type { Bot } from 'grammy';

export interface TelegramMediaToolOptions {
  bot: Bot;
  chatId: number;
  allowedRoots?: string[];
  deniedPatterns?: string[];
}

export function createTelegramMediaTool(options: TelegramMediaToolOptions): AgentTool<any> {
  const { bot, chatId } = options;

  const deniedPatterns = options.deniedPatterns ?? [];

  return {
    name: 'telegram_send_media',
    label: 'Send local file or image to the user via Telegram',
    description:
      'Send a local image, picture, photo, screenshot, or any file on disk to the Telegram user you are chatting with. Use this tool whenever the user asks you to send a file, picture, or image. Provide the full absolute path of the file on the local filesystem.',
    parameters: Type.Object({
      filePath: Type.String({
        description: 'The absolute path of the file to send, e.g. /tmp/image.png',
      }),
    }),
    execute: async (_toolCallId: string, params: { filePath: string }) => {
      try {
        const resolved = resolveMediaPath(params.filePath, deniedPatterns);
        if (!resolved.ok) {
          return { content: [{ type: 'text' as const, text: resolved.error }] };
        }
        const read = await readMediaBuffer(resolved.filePath);
        if (!read.ok) {
          return { content: [{ type: 'text' as const, text: read.error }] };
        }

        const { fileName, kind } = resolved;

        // grammY supports sending Buffer as InputFile with a filename
        const inputFile = new InputFile(read.buffer, fileName);

        if (kind === 'image') {
          void (await bot.api.sendPhoto(chatId, inputFile));
          return { content: [{ type: 'text' as const, text: `Image sent: ${fileName}` }] };
        }

        if (kind === 'video') {
          void (await bot.api.sendVideo(chatId, inputFile));
          return { content: [{ type: 'text' as const, text: `Video sent: ${fileName}` }] };
        }

        void (await bot.api.sendDocument(chatId, inputFile));
        return { content: [{ type: 'text' as const, text: `File sent: ${fileName}` }] };
      } catch (err: any) {
        return {
          content: [{ type: 'text' as const, text: `Failed to send media: ${err.message}` }],
        };
      }
    },
  } as AgentTool<any>;
}

export async function sendTelegramMediaBuffer(
  bot: Bot,
  chatId: number,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<void> {
  const inputFile = new InputFile(buffer, fileName);
  if (mimeType.startsWith('image/')) {
    await bot.api.sendPhoto(chatId, inputFile);
    return;
  }
  if (mimeType.startsWith('video/')) {
    await bot.api.sendVideo(chatId, inputFile);
    return;
  }
  await bot.api.sendDocument(chatId, inputFile);
}
