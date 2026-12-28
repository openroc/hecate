# 文档索引

README 只讲这是什么、怎么用；内部实现与开发过程都放在这里。

| 文档 | English | 内容 |
| --- | --- | --- |
| [界面实现细节](ui.zh-CN.md) | [English](ui.md) | 无边框窗口、图标生成链路、设置解析点、i18n 层、明暗主题、状态机 |
| [P2P 直播链路与转发](protocol.zh-CN.md) | [English](protocol.md) | 帧格式、转发树、房间鉴权、WebM 分帧器 |
| [本地视频轮播直播](playlist-broadcast.zh-CN.md) | [English](playlist-broadcast.md) | 不开摄像头、改为轮播本地视频目录的设计：自定义文件协议、canvas + WebAudio 采集、切换文件时流不断 |
| [DHT 引导节点](dht-bootstrap.zh-CN.md) | [English](dht-bootstrap.md) | 公网与自建引导、局域网直连、加入过程计时 |
| [关键帧、Cluster 与媒体缓存](keyframes-and-cache.zh-CN.md) | [English](keyframes-and-cache.md) | 实测 GOP、Cluster 与关键帧的区别、迟到补发的起点、缓存窗口与等待时间去向 |
| [配置与验证脚本](configuration.zh-CN.md) | [English](configuration.md) | 环境变量、配置文件、自动化钩子、不开 GUI 的验证 |
| [验证结论（2026-12-24）](verification.zh-CN.md) | [English](verification.md) | 跨机实测、30 peer 组网、掉线/恢复、候选储备、证据 sha256 |
| [排错与已知限制](troubleshooting.zh-CN.md) | [English](troubleshooting.md) | 实际遇到过的故障与仍未验证的部分 |
| [P2P Mesh 规模实验系列报告归档](stablility/README.md) | [English](stablility/README.md) | 规模实验系列全部 13 份报告的归档副本，入口是汇总报告 |

回到 [中文 README](../README.zh-CN.md) · [English README](../README.md)
