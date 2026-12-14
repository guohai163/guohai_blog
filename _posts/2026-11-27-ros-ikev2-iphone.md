---
layout: post
title:  "用 RouterOS v7 搭建 IKEv2 VPN，让 iPhone 用证书连回家"
date:   2026-11-27 00:00:00
categories: [routeros, vpn]
tags: [routeros, vpn, ikev2, ios]
image: /doc-pic/2026/exec-660c143b-6381-4daa-b9d3-54afc7b0b2ee.png
---

前面写过家里的 RouterOS 怎么搭 WireGuard 和 SSTP。这次我遇到的是另一个场景。人在外面，想让 iPhone 用系统自带的 VPN 连回家。之前用的是 L2TP，这次换成 IKEv2，顺手把证书怎么签、手机怎么填，以及那个让我反复重试的认证选项记下来。[上一篇 RouterOS VPN 文章](/routeros/vpn/2026/03/01/ros-wg-sstp.html)

> **2026 年 12 月 14 日更新**　给第二部手机配完以后，我把下面的路由器配置和证书签发做成了 Web App。想先看怎么自动配置 ROS、让 iPhone 扫码领取描述文件，可以接着读[《手动配 IKEv2 太麻烦，我给 RouterOS 写了个 Web App，让 iPhone 扫码领配置》](/routeros/vpn/2026/12/14/ros-ikev2-web.html)。本文保留了手动配置命令和两次连接失败的排查过程。

## 为什么我想把手机上的 L2TP/IPsec 换掉？

我平时在外面会用手机访问家里的内网。最典型的场景是走出办公室，手机从 Wi‑Fi 切到 4G 或 5G，出口 IP 跟着变了。这次给家里的 hAP ax³ 配 IKEv2，我主要看中这三点。

- **换网时有机会保住隧道。** 传统的 L2TP/IPsec 遇到出口 IP 变化，通常要重新拨号。IKEv2 的 MOBIKE 扩展允许客户端在双方都支持时，把已建立的隧道迁移到新地址。我这次在 Wi‑Fi 上验证了连接，Wi‑Fi 和蜂窝网络之间的切换还没实测。[MOBIKE 协议规范](https://www.rfc-editor.org/info/rfc4555/)
- **少一层 L2TP/PPP。** IKEv2 负责协商，IPsec 隧道直接承载 IP 流量。手机拨号时少了 L2TP 和 PPP 这两层，排查也可以直接从 IKE 握手和 IPsec 会话入手。[RouterOS IKEv2 证书接入手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)
- **每部手机可以单独管理。** 我给每部手机发一张客户端证书，iPhone 用系统自带的 VPN 就能连回家。如果某部手机丢了，可以单独禁用它在 RouterOS 上的接入条目，其他手机继续用各自的证书。[RouterOS IPsec 身份配置](https://help.mikrotik.com/docs/spaces/ROS/pages/11993097/IPsec)

## IKEv2 从握手到发送数据

![iPhone 与 RouterOS 的 IKEv2 握手、ESP 数据传输和解密后的分流](/doc-pic/ros/ikev2-handshake-flow.png)

1. **IKE_SA_INIT** 协商加密算法并进行 Diffie–Hellman 密钥交换。双方用派生的 IKE 密钥保护后续握手消息。
2. **IKE_AUTH** 完成证书认证，并协商第一对用于传输业务数据的 ESP 安全关联（Child SA）。RouterOS 同时向 iPhone 提供 VPN 地址和 DNS，双方协商 IPv4 全隧道的流量范围。
3. **ESP** 承载手机的 IPv4 数据。RouterOS 解密后按下文的规则处理内网请求、DNS 和公网流量，并使用反向 ESP 安全关联加密回包。外层连接也可以使用 IPv6，图中的全隧道范围指内层 IPv4。 [RFC 7296 §1.2](https://www.rfc-editor.org/rfc/rfc7296.html#section-1.2)

### 一、 先定好公网域名和内网网段

| 项目 | 值 |
|---|---|
| 路由器 | MikroTik hAP ax³，RouterOS 7.18.2 |
| WinBox 管理地址 | `192.168.120.1` |
| 公网服务器地址和远程 ID | `vpn.example.com` |
| 协议和认证 | IKEv2/IPsec，客户端证书数字签名 |
| 根 CA | RouterOS 名称 `home-ikev2-ca`，证书通用名称 `Home-IKEv2-Root-CA`，有效期约 10 年 |
| 服务端证书 | `home-ikev2-server`，CN 和 DNS SAN 均为公网域名 |
| 首部 iPhone 的证书和本地 ID | `home-ikev2-iphone` |
| IKEv2 peer 和 profile | `ikev2-peer`、`ikev2-profile` |
| Mode Config 和策略组 | `ikev2-cfg`、`ikev2-policies` |
| 地址池 | `ikev2-pool`，`10.120.0.10–10.120.0.50`，客户端前缀长度 `/32` |
| 隧道范围和 DNS | `0.0.0.0/0`、`192.168.120.1` |

`vpn.example.com` 是示例域名，动手时换成自己的公网域名。服务端证书的 CN 和 DNS SAN、RouterOS Identity 的 `my-id`、手机的 **Server** 和 **Remote ID** 都用这个域名。VPN 地址池要避开家里的 LAN 和其他 VPN 网段。如果路由器前面还有一台做 NAT 的设备，要把 UDP 500 和 4500 转发到 RouterOS。

### 二、 在 RouterOS 上搭建 IKEv2 服务端

打开 WinBox 的 **New Terminal**，按下面的顺序分段执行。

#### 1. 建立 IPsec profile、地址池和监听 peer

```routeros
# 创建 IKE 握手配置，指定 SHA-256、AES-256 和 Diffie–Hellman 组。
/ip ipsec profile add name=ikev2-profile hash-algorithm=sha256 enc-algorithm=aes-256 dh-group=modp2048
# 定义 ESP 的加密与完整性算法，关闭额外的 PFS 密钥交换。
/ip ipsec proposal add name=ikev2-proposal auth-algorithms=sha256 enc-algorithms=aes-256-cbc pfs-group=none
# 为接入的 iPhone 分配专用 VPN 地址池。
/ip pool add name=ikev2-pool ranges=10.120.0.10-10.120.0.50
# 配置服务端下发的地址池、DNS 和 IPv4 全隧道范围。
/ip ipsec mode-config add name=ikev2-cfg responder=yes address-pool=ikev2-pool address-prefix-length=32 system-dns=no static-dns=192.168.120.1 split-include=0.0.0.0/0
# 创建 IKEv2 专用的 IPsec 策略组。
/ip ipsec policy group add name=ikev2-policies
# 创建 IPv4 策略模板，供连接时生成到客户端地址的动态策略。
/ip ipsec policy add group=ikev2-policies proposal=ikev2-proposal template=yes src-address=0.0.0.0/0 dst-address=10.120.0.0/24
# 建立被动 IKEv2 对端，等待手机发起连接。
/ip ipsec peer add name=ikev2-peer profile=ikev2-profile exchange-mode=ike2 passive=yes send-initial-contact=no
```

`split-include=0.0.0.0/0` 让 iPhone 将 IPv4 流量送入隧道并使用 ROS 下发的 DNS。出口由第 5 步的 ROS 规则决定。 [MikroTik IKEv2 部署手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)

#### 2. 签发并导出根 CA

```routeros
# 创建根 CA 证书条目，并设置签发证书和签署吊销列表的用途。
/certificate add name=home-ikev2-ca common-name=Home-IKEv2-Root-CA key-size=3072 days-valid=3653 key-usage=key-cert-sign,crl-sign
# 自签根 CA，供后续签发服务端和客户端证书。
/certificate sign home-ikev2-ca
# 查看根 CA 的状态和信任属性。
/certificate print detail where name="home-ikev2-ca"
# 导出 PEM 格式的根 CA 公共证书，供 iPhone 安装。
/certificate export-certificate home-ikev2-ca type=pem file-name=home-ikev2-ca
```

等待签名显示 `progress: done`，确认根 CA 条目为 `trusted=yes`。本次根 CA 的签发日期为 2026-11-26。随后在 WinBox **Files** 中下载 `home-ikev2-ca.crt`，先在手机上安装和信任。这个 PEM 导出只包含公钥证书，CA 私钥留在路由器的证书库里。

#### 3. 签发服务端和第一部 iPhone 的证书

```routeros
# 创建服务端证书条目，将 VPN 域名写入证书的 DNS SAN。
/certificate add name=home-ikev2-server common-name=vpn.example.com subject-alt-name=DNS:vpn.example.com days-valid=3652 key-usage=digital-signature,tls-server
# 用根 CA 签发服务端证书。
/certificate sign home-ikev2-server ca=home-ikev2-ca

# 创建第一台 iPhone 的客户端证书条目，填入对应的 DNS SAN。
/certificate add name=home-ikev2-iphone common-name=home-ikev2-iphone subject-alt-name=DNS:home-ikev2-iphone days-valid=3652 key-usage=digital-signature,tls-client
# 用根 CA 签发第一台 iPhone 的客户端证书。
/certificate sign home-ikev2-iphone ca=home-ikev2-ca
```

示例按同一天签发计算。若推迟签发，调整有效天数，让两张证书都在根 CA 到期前到期。服务端证书的 DNS SAN 用于匹配手机填写的 **Remote ID**。客户端证书的 DNS SAN 对应手机的 **Local ID**。[MikroTik 证书接入手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)

#### 4. 建立 IPsec Identity

每部手机建一条 Identity。让 RouterOS 按该手机的专属证书匹配，并显式指定服务端域名。

```routeros
# 用客户端证书匹配这台 iPhone，并绑定服务端证书、地址配置和策略模板组。
/ip ipsec identity add peer=ikev2-peer auth-method=digital-signature certificate=home-ikev2-server my-id=fqdn:vpn.example.com match-by=certificate remote-id=fqdn:home-ikev2-iphone remote-certificate=home-ikev2-iphone generate-policy=port-strict mode-config=ikev2-cfg policy-template-group=ikev2-policies comment=home-ikev2-iphone
```

在 WinBox 的 **IP → IPsec → Identities** 中，`certificate` 选服务端证书，`remote-certificate` 选这部手机的证书。`match-by=certificate` 绑定该客户端证书。`my-id` 对应手机的 **Remote ID**，`remote-id` 填这部手机的 **Local ID**。RouterOS 用 `fqdn:` 标明标识类型，手机只填后面的值。[RouterOS Identity 参数](https://manual.mikrotik.com/docs/cli-reference/ip/ipsec/identity/)

#### 5. 设置 ROS 分流和防火墙

iPhone 的全部 IPv4 流量先进入 IKEv2。ROS 将四段内网送入主路由表，将命中 `gfw-ip` 的连接送入 `mh3139`，其余公网流量使用家庭 WAN。

1. **IP → Firewall → Address Lists**。建立 `IKEv2-Pool-Clients`，加入 `10.120.0.10-10.120.0.50`。另建 `IKEv2-Pool-Direct`，加入 `192.168.120.0/24`、`192.168.88.0/24`、`192.168.6.0/24` 和 `10.12.0.0/16`。确认各网段的去程路由和返回 VPN 池的路径。
2. **IP → DNS**。现网已启用 `Allow Remote Requests`。在防火墙 `input` 链的末尾丢弃规则之前，分别放行来自客户端地址列表、匹配 `ipsec-policy=in,ipsec`、目的为 `192.168.120.1` 的 UDP 和 TCP 53。现网 89 条启用的 `gfw-ip` 静态转发使用 `8.8.8.8`，由 ROS 的 `output` 标记与源 NAT 经 Mihomo 发送。普通查询继续使用 ROS 的现有上游。
3. **IP → Routes**。确认 `mh3139` 的活动默认路由通过 `192.168.120.2%lan-bridge`。在 **IP → Firewall → Mangle** 将以下三条规则依序放在现有 `MH3139: mark selected GFW connections` 之前。

```routeros
# 让四段内网流量结束 Mangle 匹配，使用主路由表。
/ip firewall mangle add chain=prerouting action=accept ipsec-policy=in,ipsec src-address-list=IKEv2-Pool-Clients dst-address-list=IKEv2-Pool-Direct comment="IKEv2-Pool: internal via main"
# 给命中 gfw-ip 的新连接打标，供后续路由和 NAT 规则匹配。
/ip firewall mangle add chain=prerouting action=mark-connection ipsec-policy=in,ipsec src-address-list=IKEv2-Pool-Clients dst-address-type=!local dst-address-list=gfw-ip connection-state=new connection-mark=no-mark new-connection-mark=mh3139-conn passthrough=yes comment="IKEv2-Pool: mark GFW connections"
# 把带有连接标记的流量交给 mh3139 路由表，经 Mihomo 转发。
/ip firewall mangle add chain=prerouting action=mark-routing ipsec-policy=in,ipsec src-address-list=IKEv2-Pool-Clients dst-address-type=!local connection-mark=mh3139-conn new-routing-mark=mh3139 passthrough=no comment="IKEv2-Pool: route via Mihomo"
```

终端命令会把规则追加到末尾。执行后在 WinBox 将它们移到上述位置。

4. **IP → Firewall → Filter Rules**。在 FastTrack 前放行池内客户端的入站 IPsec 转发（`new,established,related`），以及发回池内客户端的出站 IPsec 回包（`established,related`）。本机使用位于 FastTrack 前的 `WG-OW: forward entry` 作插入点。新建服务端时还要在 WAN 入站丢弃前放行 IKE 的 UDP 500/4500 和 ESP。
5. **IP → Firewall → NAT**。将两条池专用规则放在 `MHL2TP: symmetric return path` 前。先让目的为客户端列表且匹配 `ipsec-policy=out,ipsec` 的流量跳过源 NAT。再将来自客户端列表、带 `mh3139-conn` 和 `mh3139` 标记且经 `lan-bridge` 发往 Mihomo 的流量源 NAT 到 `192.168.120.1`。普通公网连接复用现有 WAN masquerade。 [IPsec 防火墙和路由说明](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/firewall-and-routing/)

**已有客户端的切换顺序。** 先确认 `ikev2-policies` 有源为 `0.0.0.0/0`、目标为 `10.120.0.0/24` 的 IPv4 模板。上述规则就绪后编辑共享的 `ikev2-cfg`，将 `Split Include` 改为 `0.0.0.0/0`，关闭 `System DNS`，填写 `Static DNS=192.168.120.1`。绑定该条目的客户端各自重连后生效。本文的全隧道覆盖 IPv4。

#### 6. 导出手机使用的 PKCS#12

在 WinBox **System → Certificates** 打开 `home-ikev2-iphone`，选择 **Export** 和 **PKCS#12**，设置导出密码，再到 **Files** 下载 `cert_export_home-ikev2-iphone.p12`。命令行等效操作如下，先把占位文字替换成该文件的专用密码。

```routeros
# 将第一台 iPhone 的证书和私钥打包为受密码保护的 PKCS#12 文件。
/certificate export-certificate home-ikev2-iphone type=pkcs12 export-passphrase="REPLACE_WITH_EXPORT_PASSWORD"
```

`.p12` 包含客户端私钥，私下发给对应手机，导入时使用导出密码。公共根证书 `.crt` 可以给每部已获准接入的手机使用。可在 WinBox **Files → Download** 下载后，通过隔空投送等方式传给目标设备。

#### 7. 接入另一部手机

下面以 `home-ikev2-phone02` 为例。每部手机使用自己的证书、Local ID 和 Identity 条目。沿用同一个根 CA、服务端证书和公网域名。

```routeros
# 创建第二台手机的独立客户端证书条目，有效期设为 365 天。
/certificate add name=home-ikev2-phone02 common-name=home-ikev2-phone02 subject-alt-name=DNS:home-ikev2-phone02 days-valid=365 key-usage=digital-signature,tls-client
# 用同一个根 CA 签发第二台手机的证书。
/certificate sign home-ikev2-phone02 ca=home-ikev2-ca
# 为第二台手机建立独立的证书认证条目，绑定共享隧道配置。
/ip ipsec identity add peer=ikev2-peer auth-method=digital-signature certificate=home-ikev2-server my-id=fqdn:vpn.example.com match-by=certificate remote-id=fqdn:home-ikev2-phone02 remote-certificate=home-ikev2-phone02 generate-policy=port-strict mode-config=ikev2-cfg policy-template-group=ikev2-policies comment=home-ikev2-phone02
# 将第二台手机的证书和私钥导出为受密码保护的 PKCS#12 文件。
/certificate export-certificate home-ikev2-phone02 type=pkcs12 export-passphrase="REPLACE_WITH_EXPORT_PASSWORD"
```

示例使用 365 天的客户端证书。后续签发时按实际需要设置有效期，并确保结束日期在根 CA 到期前。对于需要暂停接入的设备，可将对应的 Identity 禁用。恢复时在同一条目上启用。

```routeros
# 禁用第二台手机的认证条目，阻止它再次建立连接。
/ip ipsec identity disable [find where peer="ikev2-peer" and comment="home-ikev2-phone02"]
```

### 三、 在 iPhone 上添加 IKEv2

1. 先打开 `home-ikev2-ca.crt`，在 **设置 → 通用 → VPN 与设备管理** 安装已下载的描述文件。
2. 打开 **设置 → 通用 → 关于本机 → 证书信任设置**，为 **Home-IKEv2-Root-CA** 开启完全信任。[Apple 根证书信任说明](https://support.apple.com/en-us/102390)
3. 打开该手机自己的 `.p12`，在 **VPN 与设备管理** 中完成安装。输入导出密码。
4. 打开 **设置 → 通用 → VPN 与设备管理 → VPN → 添加 VPN 配置**。已有 `HOME-IKEV` 时点旁边的 ⓘ，再点 **Edit**。
5. 按下表填写。将 **User Authentication** 选为 **None** 后返回，确认 **Use Certificate** 开启，并在 **Certificate** 中选中该手机的客户端证书。
6. 点 **Done** 保存，回到 VPN 页面打开 **VPN Status**。

| iPhone 字段 | 第一部手机的值 |
|---|---|
| Type | `IKEv2` |
| Description | `HOME-IKEV`，名称可自定 |
| Server | `vpn.example.com` |
| Remote ID | `vpn.example.com` |
| Local ID | `home-ikev2-iphone` |
| User Authentication | `None` |
| Use Certificate | 开启 |
| Certificate | `home-ikev2-iphone` |
| Proxy | `Off` |

**两个地方都写着 Certificate，到底点哪个？**

我第一次选的是 **User Authentication → Certificate**，手机拨了几次，路由器一直报 `identity not found`。后来回到这个页面，把 **User Authentication** 改成 **None**，下面就能看到独立的 **Use Certificate** 开关。打开它，选好客户端证书，点 **Done** 再连，手机终于显示 **Connected**。

这里的 **None** 指额外的用户认证。设备证书的数字签名由下面的 **Use Certificate** 控制。[iOS 手动配置示例](https://github.com/hwdsl2/setup-ipsec-vpn/issues/1818)

### 四、 Android 怎么接入？

1. 安装 **strongSwan VPN Client**，准备公共根 CA 和该手机专属的 `.p12`。
2. 新建 VPN 配置，服务器填写 `vpn.example.com`，VPN 类型选 **IKEv2 Certificate**。
3. 在用户证书处导入该设备的 `.p12`，输入导出密码并选中该证书。
4. 在 CA 证书选项中指定 `Home-IKEv2-Root-CA`。如列表未显示，先导入公钥 CA 文件，再返回选择。
5. 在高级设置中将客户端身份填为该设备的 Local ID，例如 `home-ikev2-phone02`。如单独填写服务器身份，使用同一公网域名。保存后点配置名称连接。[strongSwan Android 文档](https://docs.strongswan.org/docs/latest/os/androidVpnClient.html)

Android 步骤按所用的 IKEv2 证书认证方案整理，本次实机验证使用的是 iPhone。

### 五、 握手到了，为什么还是连不上？

第一次用公司 Wi‑Fi 测试时，RouterOS 先记录 `new ike2 SA (R)`，紧接着报 `identity not found`。选对手机的设备证书后，第一部 iPhone 显示已连接。

后来加第二部 iPhone，又遇到另一种情况。RouterOS 已经记下 `peer authorized` 并分配 VPN 地址，手机还是断开。同一个 Wi‑Fi 下，第一部手机能连，第二部仍然失败。我把故障手机用数据线接到 Mac，导出手机日志，在 `NEIKEv2Provider` 的记录里找到了 `Certificate chain could not be verified` 和 `SSLHostname`。再对照路由器的认证回复，里面出现了旧 VPN 域名，和手机配置的 **Remote ID** 对不上。`peer authorized` 表示路由器已认可客户端的身份，手机还要独立校验服务端证书。[Apple 设备日志说明](https://developer.apple.com/documentation/xcode/acquiring-crash-reports-and-diagnostic-logs)

如果之前已经按旧写法为第二部手机建好了 Identity，可以直接编辑原条目。先用第一行确认只匹配到这部手机，再执行第二行。手机继续用原有的 `.p12`，并让 **Server** 和 **Remote ID** 都填写服务端证书 DNS SAN 对应的公网域名。[RouterOS Identity 参数](https://manual.mikrotik.com/docs/cli-reference/ip/ipsec/identity/)

```routeros
# 查看第二台手机当前的证书绑定和身份匹配参数。
/ip ipsec identity print detail where peer="ikev2-peer" and remote-certificate="home-ikev2-phone02"
# 修正匹配到的身份条目，明确双方的证书和 FQDN 标识。
/ip ipsec identity set [find where peer="ikev2-peer" and remote-certificate="home-ikev2-phone02"] certificate=home-ikev2-server match-by=certificate my-id=fqdn:vpn.example.com remote-id=fqdn:home-ikev2-phone02
```

改完后，第二部 iPhone 重拨成功。RouterOS 上的会话保持了四分多钟，第二阶段也显示 `established`。家中服务是否可达，还要用手机实际访问一次。

自己验收时，可以用外部 Wi‑Fi 或蜂窝网络拨号，再访问一个已知可用的家中 `192.168.120.0/24` 内网服务，同时在 WinBox **IP → IPsec → Active Peers** 和 **Installed SAs** 查看会话和流量计数。

```routeros
# 查看当前活动对端，确认 IKE 会话是否建立。
/ip ipsec active-peers print detail
# 查看 IKEv2 对端的策略、协商状态和流量范围。
/ip ipsec policy print detail where peer="ikev2-peer"
# 查看已安装的 ESP 安全关联、传输端点和字节计数。
/ip ipsec installed-sa print proplist=state,src-address,dst-address,current-bytes
# 筛选 IPsec 认证和对端日志，定位身份匹配相关的问题。
/log print without-paging where topics~"ipsec" and message~"ikev2-peer|identity not found|peer authorized|home-ikev2"
```

- 如果看到 `new ike2 SA (R)` 后接 `identity not found`，检查手机是否按上表启用设备证书，核对 Local ID、RouterOS 的 `remote-id` 和客户端证书 DNS SAN。
- 如果看到 `peer authorized` 后很快断开，查看手机端的认证错误。出现 `SSLHostname` 时，优先核对 RouterOS 实际返回的服务端证书、该证书的 DNS SAN、Identity 的 `my-id` 和手机的 **Remote ID**。也检查同一 peer 下是否还有使用其他域名或 CA 的 Identity。
- 如果手机显示已连接且内网服务不可达，检查 Active Peers 中分配的客户端地址、Installed SAs 的计数、动态策略，以及目标设备的转发和回程。
- 如需禁用第一部 iPhone 的接入，在 **IP → IPsec → Identities** 禁用注释为 `home-ikev2-iphone` 的条目。


### 验收全隧道和 ROS 分流

手机断开 Wi‑Fi 后重连 VPN。在 **IP → IPsec → Policies** 检查动态策略的源是 `0.0.0.0/0`、目标是手机的 VPN 地址。逐个访问四段内网中已知可用的服务。解析并访问 Google，检查 ROS 的 `gfw-ip` 动态条目、Mangle 命中计数和 Mihomo 连接记录。最后访问一个未命中规则的 IPv4 出口查询服务，核对显示的是家里 WAN 公网地址。

**现网验收记录。** 一个客户端取得 `10.120.0.11/32`，动态策略覆盖 `0.0.0.0/0`，第二阶段为 `established`。内网规则命中 32 个包，Mihomo 路由规则命中 357 个包，Mihomo 源 NAT 命中 11 次。四段内网服务可达性、Google 页面和普通公网出口仍需在手机端分别确认。
