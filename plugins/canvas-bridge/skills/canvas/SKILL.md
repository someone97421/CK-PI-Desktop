---
name: canvas
description: 连接 ThisIsACanvas，操作画布节点、素材和生成任务。
---

首次使用先调用 canvas_open 获取面板和当前选择。未连接时把面板链接交给用户，凭据仅在面板填写。

连接后调用 canvas_read_skill，按画布返回的规则操作。工作会话仅在创建它的对话和项目中复用。

pending 表示待人工确认；需要跟进时按工作会话查询任务，依据真实产物验收。
