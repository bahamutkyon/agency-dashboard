/**
 * grill-me bundled skill 守護：manifest 登記、SKILL.md 存在、description 窄化（避免 PM 自己誤觸發）、方法論要點。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const skillPath = path.join(root, "skills", "grill-me", "SKILL.md");

describe("grill-me bundled skill", () => {
  it("manifest 登記為 bundled、protected", () => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "capabilities.manifest.json"), "utf8"));
    const e = m.skills.expected.find((s: { name: string }) => s.name === "grill-me");
    expect(e).toMatchObject({ from: "agency-dashboard", protected: true, bundled: "skills/grill-me/" });
  });

  it("SKILL.md 存在，name 正確，description 寫明只在使用者明確要求時用", () => {
    const md = fs.readFileSync(skillPath, "utf8");
    expect(md).toMatch(/^---\r?\nname: grill-me\r?\n/);
    const desc = md.match(/\ndescription: (.+)\r?\n/)![1];
    expect(desc).toContain("明確要求");
    expect(desc).toContain("不要使用");
    expect(desc).toContain("無人值守");
  });

  it("方法論要點都在：一次一題、我的建議、確認清單、夠了就收、照你建議", () => {
    const md = fs.readFileSync(skillPath, "utf8");
    for (const k of ["一次一題", "我的建議", "✅ 確認清單", "夠了", "照你建議", "DISPATCH 的 context"]) {
      expect(md).toContain(k);
    }
  });
});
