import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { ILinkClient } from "../src/client.js";

function makeTempFile(content = "fake docx content"): string {
  const file = path.join(
    os.tmpdir(),
    `ilink-test-${Date.now()}-${Math.random().toString(36).slice(2)}.docx`,
  );
  fs.writeFileSync(file, Buffer.from(content));
  return file;
}

function okJson(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify(body),
    headers: new Headers(),
  } as unknown as Response;
}

function okCdn(downloadParam: string): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => "",
    headers: new Headers({ "x-encrypted-param": downloadParam }),
  } as unknown as Response;
}

function errResponse(status: number, body = "error"): Response {
  return {
    ok: false,
    status,
    statusText: "Error",
    text: async () => body,
    headers: new Headers(),
  } as unknown as Response;
}

describe("ILinkClient.sendFile（getuploadurl → CDN → sendmessage）", () => {
  let client: ILinkClient;
  let tempFile: string;

  beforeEach(() => {
    client = new ILinkClient({
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "test-token",
    });
    tempFile = makeTempFile("docx content for send test");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  });

  it("按三段式完成：getuploadurl → CDN upload → sendmessage", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ ret: 0, upload_param: "ENC_UPLOAD_PARAM" }))
      .mockResolvedValueOnce(okCdn("ENC_DOWNLOAD_PARAM"))
      .mockResolvedValueOnce(okJson({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "user-abc",
      contextToken: "ctx-token",
      filePath: tempFile,
      fileName: "报价单.docx",
    });

    expect(mockFetch).toHaveBeenCalledTimes(3);

    const [uploadUrl, uploadInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(uploadUrl).toContain("/ilink/bot/getuploadurl");
    const uploadBody = JSON.parse(uploadInit.body as string) as Record<string, unknown>;
    expect(uploadBody.media_type).toBe(3);
    expect(uploadBody.to_user_id).toBe("user-abc");
    expect(uploadBody.no_need_thumb).toBe(true);
    expect(typeof uploadBody.filekey).toBe("string");
    expect((uploadBody.aeskey as string).length).toBe(32);
    expect(uploadBody.rawsize).toBeGreaterThan(0);

    const [cdnUrl, cdnInit] = mockFetch.mock.calls[1] as [string, RequestInit];
    expect(cdnUrl).toMatch(/^https:\/\/novac2c\.cdn\.weixin\.qq\.com\/c2c\/upload\?/);
    expect(cdnUrl).toContain("encrypted_query_param=ENC_UPLOAD_PARAM");
    expect(cdnUrl).toContain(`filekey=${uploadBody.filekey as string}`);
    expect(cdnInit.method).toBe("POST");
    expect((cdnInit.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/octet-stream",
    );
    const ciphertext = cdnInit.body as Buffer;
    expect(ciphertext.length % 16).toBe(0);
    expect(ciphertext.length).toBe(uploadBody.filesize as number);

    const [sendUrl, sendInit] = mockFetch.mock.calls[2] as [string, RequestInit];
    expect(sendUrl).toContain("/ilink/bot/sendmessage");
    const sendBody = JSON.parse(sendInit.body as string) as {
      msg: {
        to_user_id: string;
        context_token: string;
        item_list: Array<{
          type: number;
          file_item: {
            file_name: string;
            len: string;
            media: { encrypt_query_param: string; aes_key: string; encrypt_type: number };
          };
        }>;
      };
    };
    expect(sendBody.msg.to_user_id).toBe("user-abc");
    expect(sendBody.msg.context_token).toBe("ctx-token");
    const item = sendBody.msg.item_list[0];
    expect(item.type).toBe(4);
    expect(item.file_item.file_name).toBe("报价单.docx");
    expect(item.file_item.len).toBe(String(fs.statSync(tempFile).size));
    expect(item.file_item.media.encrypt_query_param).toBe("ENC_DOWNLOAD_PARAM");
    expect(item.file_item.media.encrypt_type).toBe(1);
    // 协议规定文件走 base64(hex 32 字符)，解码后长度 = 32
    const decodedAesKey = Buffer.from(item.file_item.media.aes_key, "base64");
    expect(decodedAesKey.length).toBe(32);
    expect(/^[0-9a-f]{32}$/.test(decodedAesKey.toString("ascii"))).toBe(true);
  });

  it("CDN 上传的密文可用 aeskey 解回原文", async () => {
    const plaintext = fs.readFileSync(tempFile);
    let capturedAesKeyHex = "";
    let capturedCiphertext: Buffer | null = null;

    const mockFetch = vi
      .fn()
      .mockImplementationOnce(async (_url, init: RequestInit) => {
        capturedAesKeyHex = (JSON.parse(init.body as string) as { aeskey: string })
          .aeskey;
        return okJson({ ret: 0, upload_param: "P" });
      })
      .mockImplementationOnce(async (_url, init: RequestInit) => {
        capturedCiphertext = init.body as Buffer;
        return okCdn("D");
      })
      .mockResolvedValueOnce(okJson({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "u",
      contextToken: "c",
      filePath: tempFile,
      fileName: "f.docx",
    });

    const key = Buffer.from(capturedAesKeyHex, "hex");
    const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
    const decrypted = Buffer.concat([
      decipher.update(capturedCiphertext!),
      decipher.final(),
    ]);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it("getuploadurl 失败（HTTP 5xx）不会调用 CDN 或 sendmessage", async () => {
    const mockFetch = vi.fn().mockResolvedValue(errResponse(500));
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/500/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("CDN 上传返回 4xx 不重试且立即抛错", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ ret: 0, upload_param: "P" }))
      .mockResolvedValueOnce(errResponse(404, "Not Found"));
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/404/);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("CDN 缺少 x-encrypted-param 响应头时抛错（耗尽重试）", async () => {
    const noHeaderRes = {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => "",
      headers: new Headers(),
    } as unknown as Response;
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ ret: 0, upload_param: "P" }))
      .mockResolvedValue(noHeaderRes);
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/x-encrypted-param/);
  });

  it("sendmessage 失败时抛错（已完成 upload）", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ ret: 0, upload_param: "P" }))
      .mockResolvedValueOnce(okCdn("D"))
      .mockResolvedValueOnce(errResponse(403, "Forbidden"));
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/403/);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("getuploadurl 响应缺少 upload_param 时抛错", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(okJson({ ret: 0 })),
    );

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/upload_param/);
  });

  it("空文件拒绝发送", async () => {
    const emptyFile = path.join(os.tmpdir(), `empty-${Date.now()}.docx`);
    fs.writeFileSync(emptyFile, Buffer.alloc(0));
    try {
      await expect(
        client.sendFile({
          to: "u",
          contextToken: "c",
          filePath: emptyFile,
          fileName: "empty.docx",
        }),
      ).rejects.toThrow(/empty file/);
    } finally {
      fs.unlinkSync(emptyFile);
    }
  });

  it("携带 Bearer token + channel_version", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ ret: 0, upload_param: "P" }))
      .mockResolvedValueOnce(okCdn("D"))
      .mockResolvedValueOnce(okJson({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "u",
      contextToken: "c",
      filePath: tempFile,
      fileName: "f.docx",
    });

    for (const idx of [0, 2]) {
      const [, init] = mockFetch.mock.calls[idx] as [string, RequestInit];
      expect((init.headers as Record<string, string>)["Authorization"]).toMatch(
        /Bearer test-token/,
      );
      const body = JSON.parse(init.body as string) as {
        base_info?: { channel_version?: string };
      };
      // 媒体相关（getuploadurl / sendmessage(file)）按官方协议走 2.0.0
      expect(body.base_info?.channel_version).toBe("2.0.0");
    }
  });
});
