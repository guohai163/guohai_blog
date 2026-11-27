---
layout: post
title:  "用 RouterOS v7 搭建 IKEv2 VPN，让 iPhone 用证书连回家"
date:   2026-11-27 00:00:00
categories: [routeros, vpn]
tags: [routeros, vpn, ikev2, ios]
image: /doc-pic/2020-03/ros-l2tp/exec-660c143b-6381-4daa-b9d3-54afc7b0b2ee.png
---

前面写过家里的 RouterOS 怎么搭 WireGuard 和 SSTP。这次我遇到的是另一个场景。人在外面，想让 iPhone 用系统自带的 VPN 连回家。之前用的是 L2TP，这次换成 IKEv2，顺手把证书怎么签、手机怎么填，以及那个让我反复重试的认证选项记下来。[上一篇 RouterOS VPN 文章](/routeros/vpn/2026/03/01/ros-wg-sstp.html)

## 为什么我想把手机上的 L2TP/IPsec 换掉？

我平时在外面会用手机访问家里的内网。最典型的场景是走出办公室，手机从 Wi‑Fi 切到 4G 或 5G，出口 IP 跟着变了。这次给家里的 hAP ax³ 配 IKEv2，我主要看中这三点。

- **换网时有机会保住隧道。** 传统的 L2TP/IPsec 遇到出口 IP 变化，通常要重新拨号。IKEv2 的 MOBIKE 扩展允许客户端在双方都支持时，把已建立的隧道迁移到新地址。我这次在 Wi‑Fi 上验证了连接，Wi‑Fi 和蜂窝网络之间的切换还没实测。[MOBIKE 协议规范](https://www.rfc-editor.org/info/rfc4555/)
- **少一层 L2TP/PPP。** IKEv2 负责协商，IPsec 隧道直接承载 IP 流量。手机拨号时少了 L2TP 和 PPP 这两层，排查也可以直接从 IKE 握手和 IPsec 会话入手。[RouterOS IKEv2 证书接入手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)
- **每部手机可以单独管理。** 我给每部手机发一张客户端证书，iPhone 用系统自带的 VPN 就能连回家。如果某部手机丢了，可以单独禁用它在 RouterOS 上的接入条目，其他手机继续用各自的证书。[RouterOS IPsec 身份配置](https://help.mikrotik.com/docs/spaces/ROS/pages/11993097/IPsec)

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
| 分流网段 | `192.168.120.0/24` |

`vpn.example.com` 是示例域名，动手时换成自己的公网域名。证书的 CN、DNS SAN 和手机的 Server、Remote ID 都用同一个域名。VPN 地址池要避开家里的 LAN 和其他 VPN 网段。如果路由器前面还有一台做 NAT 的设备，要把 UDP 500 和 4500 转发到 RouterOS。

### 二、 在 RouterOS 上搭建 IKEv2 服务端

打开 WinBox 的 **New Terminal**，按下面的顺序分段执行。

#### 1. 建立 IPsec profile、地址池和监听 peer

```routeros
/ip ipsec profile add name=ikev2-profile hash-algorithm=sha256 enc-algorithm=aes-256 dh-group=modp2048
/ip ipsec proposal add name=ikev2-proposal auth-algorithms=sha256 enc-algorithms=aes-256-cbc pfs-group=none
/ip pool add name=ikev2-pool ranges=10.120.0.10-10.120.0.50
/ip ipsec mode-config add name=ikev2-cfg responder=yes address-pool=ikev2-pool address-prefix-length=32 system-dns=no split-include=192.168.120.0/24
/ip ipsec policy group add name=ikev2-policies
/ip ipsec policy add group=ikev2-policies proposal=ikev2-proposal template=yes src-address=0.0.0.0/0 dst-address=10.120.0.0/24
/ip ipsec peer add name=ikev2-peer profile=ikev2-profile exchange-mode=ike2 passive=yes send-initial-contact=no
```

`split-include` 告诉手机把家里网段的流量送进隧道。策略模板把客户端地址限制在 VPN 地址池所在网段。实际允许访问的目标由下面的防火墙规则约束。先用内网 IP 验收，iOS 在分流模式下可能不会使用 RouterOS 下发的 DNS。[MikroTik IKEv2 部署手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)

#### 2. 签发并导出根 CA

```routeros
/certificate add name=home-ikev2-ca common-name=Home-IKEv2-Root-CA key-size=3072 days-valid=3653 key-usage=key-cert-sign,crl-sign
/certificate sign home-ikev2-ca
/certificate print detail where name="home-ikev2-ca"
/certificate export-certificate home-ikev2-ca type=pem file-name=home-ikev2-ca
```

等待签名显示 `progress: done`，确认根 CA 条目为 `trusted=yes`。本次根 CA 的签发日期为 2026-11-26。随后在 WinBox **Files** 中下载 `home-ikev2-ca.crt`，先在手机上安装和信任。这个 PEM 导出只包含公钥证书，CA 私钥留在路由器的证书库里。

#### 3. 签发服务端和第一部 iPhone 的证书

```routeros
/certificate add name=home-ikev2-server common-name=vpn.example.com subject-alt-name=DNS:vpn.example.com days-valid=3652 key-usage=digital-signature,tls-server
/certificate sign home-ikev2-server ca=home-ikev2-ca

/certificate add name=home-ikev2-iphone common-name=home-ikev2-iphone subject-alt-name=DNS:home-ikev2-iphone days-valid=3652 key-usage=digital-signature,tls-client
/certificate sign home-ikev2-iphone ca=home-ikev2-ca
```

示例按同一天签发计算。若推迟签发，调整有效天数，让两张证书都在根 CA 到期前到期。服务端证书的 DNS SAN 用于匹配手机填写的 **Remote ID**。客户端证书的 DNS SAN 对应手机的 **Local ID**。[MikroTik 证书接入手册](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/road-warrior-ikev2-certificates/)

#### 4. 建立 IPsec Identity

每部手机建一条 Identity。这个例子用客户端证书的 DNS SAN 作为手机的 Local ID。

```routeros
/ip ipsec identity add peer=ikev2-peer auth-method=digital-signature certificate=home-ikev2-server my-id=auto match-by=remote-id remote-id=fqdn:home-ikev2-iphone remote-certificate=home-ikev2-iphone generate-policy=port-strict mode-config=ikev2-cfg policy-template-group=ikev2-policies comment=home-ikev2-iphone
```

在 WinBox 里可以从 **IP → IPsec → Identities** 检查同名条目。RouterOS 按手机提交的 FQDN 查找该行，并使用配置的客户端证书验证数字签名。服务端 ID 由 `my-id=auto` 根据服务端证书确定。[RouterOS IPsec 参数](https://help.mikrotik.com/docs/spaces/ROS/pages/11993097/IPsec)

#### 5. 放行握手和内网流量

下面以 RouterOS 默认的 `WAN` 接口列表为例。在 WinBox 的 **Interfaces → Interface List** 里确认公网出口属于该列表。

```routeros
/ip firewall filter add chain=input action=accept in-interface-list=WAN protocol=udp dst-port=500,4500 comment="IKEv2 WAN handshake"
/ip firewall filter add chain=input action=accept in-interface-list=WAN protocol=ipsec-esp comment="IKEv2 WAN ESP"
/ip firewall filter add chain=forward action=accept ipsec-policy=in,ipsec src-address=10.120.0.0/24 dst-address=192.168.120.0/24 comment="IKEv2 clients to LAN"
/ip firewall filter add chain=forward action=drop ipsec-policy=in,ipsec src-address=10.120.0.0/24 comment="IKEv2 clients outside LAN"
/ip firewall filter add chain=forward action=accept ipsec-policy=out,ipsec src-address=192.168.120.0/24 dst-address=10.120.0.0/24 connection-state=established,related comment="LAN replies to IKEv2 clients"
/ip firewall nat add chain=srcnat action=accept ipsec-policy=out,ipsec src-address=192.168.120.0/24 dst-address=10.120.0.0/24 comment="Skip NAT for IKEv2"
```

命令会把规则追加到列表末尾。在 **IP → Firewall → Filter Rules** 中，把两条 `input` 规则移到丢弃 WAN 入站的规则之前。UDP 4500 用于 NAT 穿越，无 NAT 的连接可能直接使用 ESP。把三条 `forward` 规则按上面的顺序放在 FastTrack、通用放行和丢弃规则之前。若已有按 IPsec 策略放行的通用规则，也把这三条放在它前面。在 **NAT** 页面把最后一条移到可能匹配同一流量的 `srcnat` 或 `masquerade` 规则前。示例放行的是转发到 LAN 主机的流量，验收时选一台内网主机上的服务。[MikroTik IPsec 防火墙和路由说明](https://manual.mikrotik.com/docs/virtual-private-networks/ipsec/firewall-and-routing/)

#### 6. 导出手机使用的 PKCS#12

在 WinBox **System → Certificates** 打开 `home-ikev2-iphone`，选择 **Export** 和 **PKCS#12**，设置导出密码，再到 **Files** 下载 `cert_export_home-ikev2-iphone.p12`。命令行等效操作如下，先把占位文字替换成该文件的专用密码。

```routeros
/certificate export-certificate home-ikev2-iphone type=pkcs12 export-passphrase="REPLACE_WITH_EXPORT_PASSWORD"
```

`.p12` 包含客户端私钥，私下发给对应手机，导入时使用导出密码。公共根证书 `.crt` 可以给每部已获准接入的手机使用。可在 WinBox **Files → Download** 下载后，通过隔空投送等方式传给目标设备。

#### 7. 接入另一部手机

下面以 `home-ikev2-phone02` 为例。每部手机使用自己的证书、Local ID 和 Identity 条目。沿用同一个根 CA、服务端证书和公网域名。

```routeros
/certificate add name=home-ikev2-phone02 common-name=home-ikev2-phone02 subject-alt-name=DNS:home-ikev2-phone02 days-valid=365 key-usage=digital-signature,tls-client
/certificate sign home-ikev2-phone02 ca=home-ikev2-ca
/ip ipsec identity add peer=ikev2-peer auth-method=digital-signature certificate=home-ikev2-server my-id=auto match-by=remote-id remote-id=fqdn:home-ikev2-phone02 remote-certificate=home-ikev2-phone02 generate-policy=port-strict mode-config=ikev2-cfg policy-template-group=ikev2-policies comment=home-ikev2-phone02
/certificate export-certificate home-ikev2-phone02 type=pkcs12 export-passphrase="REPLACE_WITH_EXPORT_PASSWORD"
```

示例使用 365 天的客户端证书。后续签发时按实际需要设置有效期，并确保结束日期在根 CA 到期前。对于需要暂停接入的设备，可将对应的 Identity 禁用。恢复时在同一条目上启用。

```routeros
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

### 五、 碰到 `identity not found` 怎么排查？

我当时用公司 Wi‑Fi 测试。RouterOS 先记录了 `new ike2 SA (R)`，紧接着报 `identity not found`，所以我把排查集中到身份和证书认证。切换手机端认证方式后，我确认了 iPhone 显示 **Connected**。最终 RouterOS 会话和家中内网服务的实际访问还待核对。

自己验收时，可以用外部 Wi‑Fi 或蜂窝网络拨号，再访问一个已知可用的家中 `192.168.120.0/24` 内网服务，同时在 WinBox **IP → IPsec → Active Peers** 和 **Installed SAs** 查看会话和流量计数。

```routeros
/ip ipsec active-peers print detail
/ip ipsec policy print detail where peer="ikev2-peer"
/ip ipsec installed-sa print proplist=state,src-address,dst-address,current-bytes
/log print without-paging where topics~"ipsec" and message~"ikev2-peer|identity not found|home-ikev2"
```

- 如果看到 `new ike2 SA (R)` 后接 `identity not found`，检查手机是否按上表启用设备证书，核对 Local ID、RouterOS 的 `remote-id` 和客户端证书 DNS SAN。
- 如果手机显示已连接且内网服务不可达，检查 Active Peers 中分配的客户端地址、Installed SAs 的计数、动态策略，以及目标设备的转发和回程。
- 如需禁用第一部 iPhone 的接入，在 **IP → IPsec → Identities** 禁用注释为 `home-ikev2-iphone` 的条目。

