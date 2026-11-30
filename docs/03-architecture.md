# 架构 v0.1

采用模块化单体，独立常驻 Daemon；DSH Bundle 是客户端及执行集成入口，不拥有权威状态。

```text
Web / CLI / Desktop / DSH Bundle
             | API
          Daemon
   Core + Governance + Runtime
        Storage / Adapters
             | 
     DSH / Codex / Claude / ACP
```

目录规划：apps/{daemon,cli,web,desktop}；packages/{core,governance,runtime,storage,memory,protocol,adapters,plugin}。Scheduler 初期归 Runtime。Rust crates 按需创建。

Core 定义领域及状态转换；Governance 检查命令、授权与预算；Runtime 管理事件及执行；Storage 提供事务；Adapters 隔离外部协议。所有外部副作用经过授权执行路径。UI 不直接写数据库。

技术选型见 ADR-001。
