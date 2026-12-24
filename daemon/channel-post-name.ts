// 频道帖的自动短名: 帖子 room 还没有显式名时, 由该频道的管家 (wrc.channel.steward.<topic_id>
// 在本 room 的实例) 读一遍帖子内容、总结一个短名, 经 room_name({auto:true}) 落到 alias op
// (与显式 title 分开存, 显式 title 永远优先)。这里只放纯判定与文案; 触发 (落 trigger 行) 在
// index.ts 的 room 块里 (它持有 hub / 名册 / 绑定)。
import { rowText, type RoomState } from "../shared/room.js";

/** trigger 行的机器语义 (去重 / 查账用): 一个 room 最多一条 = 只总结一次。 */
export const POST_NAME_SYS = "post-name";

/** 这条帖子 room 该不该请管家总结一次短名 (纯): 没显式 title、没自动短名、没触发过、且已有可读文字。
 *  「是频道帖」「频道已绑管家」由调用方判, 这里只管 room 自己的状态。 */
export const postNameDue = (s: RoomState): boolean =>
  !s.title && !s.alias
  && !s.msgs.some((m) => m.kind === "trigger" && m.sys === POST_NAME_SYS)
  && s.msgs.some((m) => m.kind !== "trigger" && m.kind !== "system" && rowText(m).trim() !== "");

/** 唤醒管家去起短名的 trigger 正文: 带完整 room id, 明确 auto:true 与「不要在频道发言」。 */
export const postNameTriggerText = (room: string): string =>
  "[agentteam] 这是频道帖子 room, 还没有短名。读上面这个 room 的帖子与评论内容, 用不超过 16 个字的短名概括主题 "
  + "(直接给短名, 不带频道名、不加引号), 调用一次 room_name({room:\"" + room + "\", name:\"<短名>\", auto:true}); "
  + "已有显式名字时会被忽略。只做这一次, 不要在频道里发言或回复。";
