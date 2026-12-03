import { release } from 'node:os';

// O loopback com exclusão de processo existe desde o build 20348 do Windows.
export const supportsShareAudio = process.platform === 'win32' && Number(release().split('.')[2]) >= 20348;
