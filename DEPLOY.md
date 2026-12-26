# 部署到 Linux 服务器（1Panel）完整步骤

这套东西是**一个 Node 进程**：同时提供前台页面、管理后台、API 和上传文件。
数据库是 SQLite 单文件，**不需要 MySQL、不需要 PHP、不需要原生编译**（Node 内置 `node:sqlite`）。

```
浏览器 ──HTTPS──> Nginx/1Panel ──http──> 127.0.0.1:5181 (node server/index.mjs)
                                              ├── dist/            前台 + admin.html
                                              ├── /api /uploads   接口与图片
                                              └── /opt/songlist/data  SQLite + 备份 + 上传
```

---

## 0. 部署前准备

| 项目 | 要求 |
| --- | --- |
| Node.js | **≥ 22.5，推荐 24 LTS**（22.x 需要 `--experimental-sqlite`，24 直接可用） |
| 内存 | 512MB 够用（构建前端时建议 1GB） |
| 磁盘 | 代码 + 依赖约 300MB；数据按每 1000 首歌约 1MB 算，备份另计 |
| 依赖服务 | 无（不用数据库、不用 Redis） |

检查服务器上的 Node：

```bash
node -v        # 期望 v24.x 或 v22.5+
which node     # 记下路径，systemd 里要用，例如 /usr/bin/node
```

一键部署需要 `rsync`、`runuser`（util-linux）、pnpm 或 Corepack，在线备份还需要 `tar`。推荐在系统路径安装 Node 24，确保构建账号和服务账号均可执行。使用自定义路径可在部署时指定 `NODE_BIN=/完整路径/node`。

---

## 1. 上传代码并构建

将完整源码上传到独立目录，例如 `/root/songlist`。安装脚本会同步并清理应用目录中旧版本的文件，请将自定义配置和数据放在该目录之外。

```bash
sudo bash /root/songlist/deploy/install.sh /root/songlist
```

脚本用 `songlist-build` 在临时目录按锁文件安装、构建，成功后将代码和产物同步到 `/opt/songlist/app`，归 root 所有。服务使用 `songlist` 账号，只在 `/opt/songlist/data` 下写入运行数据。配置存放在 `/opt/songlist/app.env`，由 root 管理，权限 600。安装脚本会保留已有配置并按其中的 `DATA_DIR` 设置写入权限。

## 2. 首次登录和服务检查

新站启动后设置管理员密码。自定义 `ADMIN_USER` 时需给脚本附加 `--user 用户名`。

```bash
sudo systemctl status songlist --no-pager
sudo -u songlist node /opt/songlist/app/scripts/reset-password.mjs --data-dir /opt/songlist/data
```

通过环境变量设置的初始密码只能用于登录和修改密码。已有账号升级时可沿用原密码。首次建库自动读取示例数据，主动清空后重启会保留空库。

本机自测（还没配 Nginx 时）：

```bash
curl -s http://127.0.0.1:5181/api/health
# {"ok":true,"songs":779,"time":...}
```

`app.env` 里几个关键项：

| 变量 | 说明 |
| --- | --- |
| `HOST=127.0.0.1` | **保持本机监听**，对外只通过 Nginx；改成 `0.0.0.0` 会让 5181 直接暴露在公网 |
| `COOKIE_SECURE=1` | 全站 HTTPS 时必须为 1；如果你先用 http 测试，先设 0，否则登录 cookie 会被浏览器丢掉、怎么都登不上 |
| `ADMIN_PASSWORD` | **只在本机第一次启动建账号时生效**，登录后改完密码就把这行删掉（数据库里只存 scrypt 哈希） |
| `BACKUP_KEEP` | 保留备份份数，默认 60 |

---

## 3. 配 Nginx 反向代理（1Panel）

1Panel 面板里：

1. **网站 → 创建网站**：选「反向代理」，域名填你的域名，代理地址 `http://127.0.0.1:5181`。
2. 打开该网站的配置文件，确认有这些头（1Panel 默认会给大部分）：

```nginx
client_max_body_size 12m;          # 上传图片走 base64，要给够
location / {
    proxy_pass http://127.0.0.1:5181;
    proxy_set_header Host              $http_host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;       # 批量导入几千行时别让网关先超时
}
```

后台写请求要求 `Origin` 与站点同源。启用 `TRUST_PROXY=1` 时，应由可信代理覆盖转发头，并保留访客请求的 Host 和端口。静态由 Nginx 托管时，`/list.txt` 和 `/profile.json` 也需要转发到 Node，它们来自 `DATA_DIR/exports`。

完整示例见 `deploy/nginx-site.conf`（包含"整站反代"和"静态交给 Nginx"两种方案）。

3. **网站 → HTTPS**：申请 Let's Encrypt 证书并开启强制 HTTPS。
4. 开启 HTTPS 后，把 `app.env` 里的 `COOKIE_SECURE` 改成 `1`，然后 `systemctl restart songlist`。

访问：

| 地址 | 用途 |
| --- | --- |
| `https://你的域名/` | 前台歌单（观众用） |
| `https://你的域名/admin` | 管理后台 |
| `https://你的域名/api/health` | 健康检查（可用于面板监控） |

---

## 4. 也可以走 Docker（1Panel 的容器 → 编排）

项目里带了 `Dockerfile` 与 `docker-compose.yml`：

```bash
cd /opt/songlist/app
# 容器里以 uid 1000 的 node 用户运行，数据目录要是它能写的
sudo install -d -o 1000 -g 1000 -m 700 data
docker compose up -d --build
docker compose ps
# 新站服务就绪后设置密码
docker compose exec songlist node scripts/reset-password.mjs
```

数据落在宿主机的 `./data`（compose 里做了卷映射）。
反向代理同样指到 `127.0.0.1:5181`。

> 如果你把 `data` 目录的属主弄错了，会看到写入失败 / SQLite 打不开数据库的报错。
> 修正：`sudo chown -R 1000:1000 ./data`，或改成挂到一个已经属于 1000 的目录。
>
> 容器内的 Node 版本是 24-alpine，`node:sqlite` 直接可用，不需要额外编译步骤。

---

## 5. 日常运维

### 在线备份

```bash
sudo node /opt/songlist/app/scripts/backup-data.mjs /opt/songlist/data "/root/backup/songlist-$(date +%F).tar.gz"
```

定时任务可用同一命令，按实际安装路径填写 Node 的绝对路径。Docker 可在宿主机项目目录用 Node 24 执行 `sudo node scripts/backup-data.mjs ./data /root/backup/songlist.tar.gz`。

脚本生成独立 SQLite 快照，清除快照里的会话，校验后将数据库、历史备份和上传文件打包。归档包含账号哈希，应限制访问并另存异地。单独保存 `app.env`。恢复时先解压到独立目录，再停服并整体替换数据目录，按 [恢复步骤](docs/DEPLOY-FRESH.md#b2-恢复) 检查属主、启动服务并重新登录。

另外后台自带三层保护，别关掉：

1. **写操作自动备份**（同类操作 5 分钟内合并成一份）；
2. 覆盖导入、清空曲库、回滚前**必定**单独备份；
3. 「备份与导出」页可以一键回滚、下载某份备份、或导出 `list.txt` / 完整 JSON。

### 升级

```bash
# 先生成备份，更新源码后重新执行安装脚本
sudo bash /root/songlist/deploy/install.sh /root/songlist
```

使用自定义账号或路径时，传入对应的 `RUN_USER`、`NODE_BIN` 等参数。更新前后端后刷新后台页面，核对代理配置和登录功能。

### 改密码 / 忘记密码

```bash
# 推荐：交互式（不回显），会用 scrypt 哈希后写库并踢掉所有旧会话
cd /opt/songlist/app && sudo -u songlist node scripts/reset-password.mjs --data-dir /opt/songlist/data

# 生成随机密码
sudo -u songlist node scripts/reset-password.mjs --data-dir /opt/songlist/data --generate
```

登录状态下也可以直接在后台「账号安全」页改。

### 换歌单（示例数据 → 你自己的）

后台「批量导入」页：粘贴表格内容 → 预览 → 选**覆盖** → 二次确认（会先自动备份）。
或者用命令行：

```bash
cd /opt/songlist/app
sudo -u songlist node scripts/reset-data.mjs --data-dir /opt/songlist/data --status
sudo -u songlist node scripts/reset-data.mjs --data-dir /opt/songlist/data \
  --import /opt/songlist/data/我的歌单.txt --replace --yes --streamer "主播名" --live "https://live.bilibili.com/xxx"
```

---

## 6. 安全清单（上线前逐条确认）

- [ ] **已改掉初始管理员密码**（后台「账号安全」），且 `app.env` 里的 `ADMIN_PASSWORD` 已删除
- [ ] 密码库存在数据库里是 `scrypt$...` 哈希（`server/data/songlist.db` 里搜不到明文）
- [ ] `HOST=127.0.0.1`，5181 端口没有暴露到公网（1Panel 安全组 / 防火墙只放 80、443）
- [ ] 全站 HTTPS 且 `COOKIE_SECURE=1`
- [ ] `/admin` 已在 Nginx 加了 `X-Robots-Tag: noindex`（`deploy/nginx-site.conf` 里有）
- [ ] `app.env` 权限 600，属主 root
- [ ] 后台「备份与导出」能正常下载备份（说明备份目录可写）
- [ ] 已配置至少每日一次的外部备份（tar 到别的机器/对象存储）

---

## 7. 排障

| 现象 | 原因与处理 |
| --- | --- |
| 启动即退出，日志写 `需要 Node 22.5 及以上` | 升级 Node；22.x 用 `node --experimental-sqlite server/index.mjs` |
| `当前 Node 无法加载 node:sqlite` | 同上；确认不是用很老的 Node 跑的 |
| `/admin` 返回 404，提示"还没有构建后台页面" | 忘了 `pnpm build`，或者 `STATIC_DIR` 指错了目录 |
| 登录点了没反应 / 登录后立刻掉线 | 用了 HTTPS 但 `COOKIE_SECURE=0`，或 http 却设成 `1`。两边保持一致后重启 |
| 登录提示"尝试次数过多" | 同一 IP 10 分钟失败 8 次会限流，等几分钟或重启服务 |
| 上传图片报 413 | Nginx 的 `client_max_body_size` 太小（给到 12m），或图片超过 3MB |
| 批量导入报错/超时 | 网关 `proxy_read_timeout` 太短；一次别贴超过几千行 |
| 前台一直显示"数据来自 list.txt" | 说明 `/api/songs` 拿不到：后端没起、Nginx 没转发 `/api`、或有缓存规则挡住了 |
| 数据库被锁 / 写入失败 | 检查 `/opt/songlist/data` 属主是不是 `songlist`，磁盘是否满了 |
| 想看每个请求 | 临时把 `LOG_LEVEL` 改成 `info` 再重启 |

查看日志：

```bash
journalctl -u songlist -f              # 实时
journalctl -u songlist -n 200 --no-pager
```

---

## 8. 目录与端口速查

```
/opt/songlist/
├── app/                    代码 + dist/（前台 index.html、后台 admin.html）
│   ├── server/             后端：index.mjs 入口、lib/、routes.mjs、API.md
│   ├── scripts/            自检与维护脚本（api-test / e2e / reset-password / reset-data）
│   └── deploy/             本部署相关文件
├── app.env                环境变量（600）
└── data/                   ★ 唯一需要备份的目录
    ├── songlist.db         SQLite（歌曲、设置、资料、会话、审计）
    ├── exports/            list.txt 和 profile.json 的运行期副本
    ├── backups/            自动与手动备份（JSON，可下载/回滚）
    └── uploads/            头像、封面等上传的图片
```

| 端口 | 用途 |
| --- | --- |
| 5181 | Node 服务（仅本机监听，由 Nginx 反代） |
| 80 / 443 | Nginx / 1Panel 对外 |
| 5180 | 仅本地开发用的 Vite dev server，服务器上不需要 |
