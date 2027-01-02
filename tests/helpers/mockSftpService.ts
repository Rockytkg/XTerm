// 测试桩：替换 src/services/sftp.ts。默认立即成功；handlers 可按测试注入 deferred 或错误。
type MockHandler = (...args: any[]) => any;

const DEFAULT_STAT = { size: 5, modified: 1700000000, mime: "text/plain" };

export const mockSftpState = {
  stat: { ...DEFAULT_STAT } as typeof DEFAULT_STAT & Record<string, unknown>,
  statCalls: 0,
  readCalls: 0,
  calls: [] as Array<{ name: string; args: any[] }>,
  handlers: {} as Record<string, MockHandler | undefined>,
};

export function resetMockSftpState() {
  mockSftpState.stat = { ...DEFAULT_STAT };
  mockSftpState.statCalls = 0;
  mockSftpState.readCalls = 0;
  mockSftpState.calls.length = 0;
  mockSftpState.handlers = {};
}

function invokeMock(name: string, args: any[], fallback: MockHandler): any {
  mockSftpState.calls.push({ name, args });
  const handler = mockSftpState.handlers[name];
  return handler ? handler(...args) : fallback(...args);
}

export async function listRemoteSftp(...args: any[]): Promise<any> {
  return invokeMock("listRemoteSftp", args, () => ({ entries: [], parent: null, path: "/" }));
}

export async function transferSftp(...args: any[]): Promise<any> {
  return invokeMock("transferSftp", args, (request) => request.transferId || null);
}

export async function listSftpTransfers(...args: any[]): Promise<any> {
  return invokeMock("listSftpTransfers", args, () => []);
}

export async function pauseSftpTransfer(...args: any[]): Promise<any> {
  return invokeMock("pauseSftpTransfer", args, () => undefined);
}

export async function resumeSftpTransfer(...args: any[]): Promise<any> {
  return invokeMock("resumeSftpTransfer", args, () => undefined);
}

export async function cancelSftpTransfer(...args: any[]): Promise<any> {
  return invokeMock("cancelSftpTransfer", args, () => undefined);
}

export async function chooseSftpDownloadPath(...args: any[]): Promise<any> {
  return invokeMock("chooseSftpDownloadPath", args, () => null);
}

export async function chooseSftpUploadFiles(...args: any[]): Promise<any> {
  return invokeMock("chooseSftpUploadFiles", args, () => []);
}

export async function deleteRemoteSftp(...args: any[]): Promise<any> {
  return invokeMock("deleteRemoteSftp", args, () => undefined);
}

export async function createRemoteSftpDir(...args: any[]): Promise<any> {
  return invokeMock("createRemoteSftpDir", args, () => undefined);
}

export async function createRemoteSftpFile(...args: any[]): Promise<any> {
  return invokeMock("createRemoteSftpFile", args, () => undefined);
}

export async function readRemoteSftpFile(...args: any[]): Promise<any> {
  mockSftpState.readCalls += 1;
  return invokeMock("readRemoteSftpFile", args, () => "hello text");
}

export async function readRemoteSftpFileBytes(...args: any[]): Promise<any> {
  return invokeMock("readRemoteSftpFileBytes", args, () =>
    Uint8Array.from("hello", (char) => char.charCodeAt(0)),
  );
}

export async function writeRemoteSftpFile(...args: any[]): Promise<any> {
  return invokeMock("writeRemoteSftpFile", args, () => ({ modified: 1700000001 }));
}

export async function statRemoteSftpFile(...args: any[]): Promise<any> {
  mockSftpState.statCalls += 1;
  return invokeMock("statRemoteSftpFile", args, () => mockSftpState.stat);
}

export async function renameRemoteSftp(...args: any[]): Promise<any> {
  return invokeMock("renameRemoteSftp", args, () => undefined);
}

export async function openSftpPreview(...args: any[]): Promise<any> {
  return invokeMock("openSftpPreview", args, () => ({ id: "preview", url: null }));
}

export async function closeSftpPreview(...args: any[]): Promise<any> {
  return invokeMock("closeSftpPreview", args, () => undefined);
}
