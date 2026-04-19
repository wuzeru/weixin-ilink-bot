import { describe, it, expect } from "vitest";
import { mapWeixinMessage } from "../src/client.js";

describe("mapWeixinMessage (media)", () => {
  it("parses text-only USER message", () => {
    const m = mapWeixinMessage({
      message_type: 1,
      from_user_id: "u1",
      to_user_id: "bot",
      context_token: "ctx",
      item_list: [{ type: 1, text_item: { text: "hi" } }],
    });
    expect(m?.content).toBe("hi");
    expect(m?.mediaItems).toBeUndefined();
  });

  it("parses file item with media url and aes key", () => {
    const m = mapWeixinMessage({
      message_type: 1,
      from_user_id: "u1",
      context_token: "ctx",
      item_list: [
        {
          type: 4,
          file_item: {
            file_name: "a.pdf",
            aes_key: "ABEiM0RVZneImaq7zN3u/w==",
            media: { url: "https://cdn.example.com/dl" },
          },
        },
      ],
    });
    expect(m?.mediaItems?.length).toBe(1);
    expect(m?.mediaItems?.[0]?.kind).toBe("file");
    expect(m?.mediaItems?.[0]?.fileName).toBe("a.pdf");
    expect(m?.mediaItems?.[0]?.url).toBe("https://cdn.example.com/dl");
    expect(m?.mediaItems?.[0]?.aesKey).toBe("ABEiM0RVZneImaq7zN3u/w==");
  });

  it("accepts user file when message_type is omitted", () => {
    const m = mapWeixinMessage({
      from_user_id: "u1",
      context_token: "ctx",
      item_list: [
        {
          type: 4,
          file_item: {
            file_name: "a.pdf",
            aes_key: "ABEiM0RVZneImaq7zN3u/w==",
            media: { url: "https://cdn.example.com/dl" },
          },
        },
      ],
    });
    expect(m?.mediaItems?.length).toBe(1);
    expect(m?.mediaItems?.[0]?.kind).toBe("file");
  });

  it("parses file_item.media.full_url + aes_key (novac2c CDN shape)", () => {
    const m = mapWeixinMessage({
      message_type: 1,
      from_user_id: "u1",
      context_token: "ctx",
      item_list: [
        {
          type: 4,
          file_item: {
            file_name: "doc.pdf",
            media: {
              aes_key: "NmRlYTcxMjZjMzhiZmRkYzYxOWZiMGQwMzFlZTk3NjQ=",
              full_url:
                "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=test",
            },
          },
        },
      ],
    });
    expect(m?.mediaItems?.length).toBe(1);
    expect(m?.mediaItems?.[0]?.url).toContain("novac2c.cdn.weixin.qq.com");
    expect(m?.mediaItems?.[0]?.fileName).toBe("doc.pdf");
  });

  it("parses file when item.type is omitted but file_item is present", () => {
    const m = mapWeixinMessage({
      message_type: 1,
      from_user_id: "u1",
      context_token: "ctx",
      item_list: [
        {
          file_item: {
            file_name: "b.doc",
            aes_key: "ABEiM0RVZneImaq7zN3u/w==",
            media: { url: "https://cdn.example.com/dl" },
          },
        },
      ],
    });
    expect(m?.mediaItems?.length).toBe(1);
    expect(m?.mediaItems?.[0]?.fileName).toBe("b.doc");
  });
});
