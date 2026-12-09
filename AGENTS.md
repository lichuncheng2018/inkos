# InkOS 项目规则

## Git 开发分支

本仓库的功能开发和缺陷修复默认直接在主分支 `master` 进行。此规则在本仓库内优先于全局的功能分支创建约定。用户当次指定开发分支时，按指定分支执行。

## 开发联动规范（Antigravity + Claude CLI）

本仓库的所有功能开发与代码编写采用标准联动模式：
1. **Antigravity 负责**：需求分析、架构设计、精准方案制定与最终的代码审查（Code Review & 验证），同时保持 Antigravity 侧的上下文精干高效。
2. **Claude CLI 负责**：代码编写与具体实现执行（通过 `claude -p` 下发任务）。由于执行端已接入廉价 API，Claude CLI 可放手全力执行复杂的代码编写与重构。
3. **分工原则**：Antigravity 不直接编写代码文件，而是输出详细执行计划交给 Claude CLI 执行，最后由 Antigravity 审查代码是否到位。
