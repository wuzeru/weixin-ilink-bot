import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { ILinkClient, ILinkSessionExpiredError } from "../src/client.js";

function makeTempFile(content = "fake docx content"): string {
  const file = path.join(
    os.tmpdir(),
    `ilink-test-${Date.now()}-${Math.random().toString(36).slice(2)}.docx`,
  );
  fs.writeFileSync(file, Buffer.from(content));
  return file;
}

function mockOkResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function mockErrorResponse(status: number, body = "error"): Response {
  return {
    ok: false,
    status,
    statusText: "Error",
    text: async () => body,
  } as unknown as Response;
}

describe("ILinkClient.uploadFile", () => {
  let client: ILinkClient;
  let tempFile: string;

  beforeEach(() => {
    client = new ILinkClient({
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "test-token",
    });
    tempFile = makeTempFile();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  });

  it("POSTs multipart to /ilink/bot/upload and returns media_id", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(mockOkResponse({ ret: 0, media_id: "abc123" }));
    vi.stubGlobal("fetch", mockFetch);

    const mediaId = await client.uploadFile(tempFile, "report.docx");

    expect(mediaId).toBe("abc123");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/ilink/bot/upload");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toContain(
      "multipart/form-data",
    );
  });

  it("accepts camelCase mediaId", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockOkResponse({ ret: 0, mediaId: "camel-id" })),
    );
    expect(await client.uploadFile(tempFile, "file.docx")).toBe("camel-id");
  });

  it("sends Bearer token auth header", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(mockOkResponse({ ret: 0, media_id: "x" }));
    vi.stubGlobal("fetch", mockFetch);
    await client.uploadFile(tempFile, "f.docx");

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Authorization"]).toMatch(
      /Bearer test-token/,
    );
  });

  it("sanitises filename to avoid CRLF/quote injection", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(mockOkResponse({ ret: 0, media_id: "safe-id" }));
    vi.stubGlobal("fetch", mockFetch);

    await client.uploadFile(tempFile, 'evil"\r\nname.docx');

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = (init.body as Buffer).toString("utf-8");
    expect(body).toContain('filename="evil___name.docx"');
    expect(body).not.toContain('filename="evil"\r\nname.docx"');
  });

  it("falls back to safe default name preserving extension", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValue(mockOkResponse({ ret: 0, media_id: "safe-id" }));
    vi.stubGlobal("fetch", mockFetch);

    await client.uploadFile(tempFile, '"\r\n');

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = (init.body as Buffer).toString("utf-8");
    expect(body).toContain('filename="file.bin"');
  });

  it("throws when response has no media_id", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockOkResponse({ ret: 0 })));
    await expect(client.uploadFile(tempFile, "f.docx")).rejects.toThrow(
      /media_id/,
    );
  });

  it("throws on HTTP 4xx with status code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockErrorResponse(401, "Unauthorized")),
    );
    await expect(client.uploadFile(tempFile, "f.docx")).rejects.toThrow(/401/);
  });

  it("throws on HTTP 5xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockErrorResponse(500, "Internal Server Error")),
    );
    await expect(client.uploadFile(tempFile, "f.docx")).rejects.toThrow(/500/);
  });

  it("wraps network errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("ENOTFOUND ilinkai.weixin.qq.com")),
    );
    await expect(client.uploadFile(tempFile, "f.docx")).rejects.toThrow(
      /ENOTFOUND/,
    );
  });

  it("throws ILinkSessionExpiredError on errcode=-14", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          mockOkResponse({ ret: 0, errcode: -14, errmsg: "session expired" }),
        ),
    );
    await expect(client.uploadFile(tempFile, "f.docx")).rejects.toBeInstanceOf(
      ILinkSessionExpiredError,
    );
  });
});

describe("ILinkClient.sendFile", () => {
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

  it("calls upload then sendmessage (2 fetches)", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(mockOkResponse({ ret: 0, media_id: "media-xyz" }))
      .mockResolvedValueOnce(mockOkResponse({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "user-abc",
      contextToken: "ctx-token",
      filePath: tempFile,
      fileName: "report.docx",
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("sendmessage includes type=4 file item structure", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(mockOkResponse({ ret: 0, media_id: "media-xyz" }))
      .mockResolvedValueOnce(mockOkResponse({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "user-abc",
      contextToken: "ctx-token",
      filePath: tempFile,
      fileName: "report.docx",
    });

    const [, sendInit] = mockFetch.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(sendInit.body as string) as {
      msg: {
        to_user_id: string;
        context_token: string;
        item_list: Array<{ type: number; file_item: Record<string, unknown> }>;
      };
    };

    expect(body.msg.to_user_id).toBe("user-abc");
    expect(body.msg.context_token).toBe("ctx-token");

    const item = body.msg.item_list[0];
    expect(item.type).toBe(4);
    expect(item.file_item.file_name).toBe("report.docx");
    expect(item.file_item.media_id).toBe("media-xyz");
  });

  it("file_item contains file size and extension", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(mockOkResponse({ ret: 0, media_id: "m1" }))
      .mockResolvedValueOnce(mockOkResponse({ ret: 0 }));
    vi.stubGlobal("fetch", mockFetch);

    await client.sendFile({
      to: "u",
      contextToken: "c",
      filePath: tempFile,
      fileName: "test.docx",
    });

    const [, sendInit] = mockFetch.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(sendInit.body as string) as {
      msg: { item_list: Array<{ file_item: Record<string, unknown> }> };
    };
    const fileItem = body.msg.item_list[0].file_item;
    expect(typeof fileItem.file_size).toBe("number");
    expect(fileItem.file_size).toBeGreaterThan(0);
    expect(fileItem.file_ext).toBe("docx");
  });

  it("does not call sendmessage when upload fails", async () => {
    const mockFetch = vi.fn().mockResolvedValue(mockErrorResponse(500));
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow();

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("throws when sendmessage fails", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(mockOkResponse({ ret: 0, media_id: "m" }))
      .mockResolvedValueOnce(mockErrorResponse(403, "Forbidden"));
    vi.stubGlobal("fetch", mockFetch);

    await expect(
      client.sendFile({
        to: "u",
        contextToken: "c",
        filePath: tempFile,
        fileName: "f.docx",
      }),
    ).rejects.toThrow(/403/);
  });
});
