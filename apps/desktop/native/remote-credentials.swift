import CryptoKit
import Foundation
import Security

// 只接受同一签名身份的桌面主进程。父进程和助手都由打包钩子签名。
func trustedParent() -> Bool {
    let pid = getppid()
    var parent: SecCode?
    var requirement: SecRequirement?
    let rule = #"identifier "com.someone97421.this-is-a-agent" and certificate leaf = H"00DBBA864BA0DDA281706D921AE75CD42DDE70A3""#
    let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
    guard pid > 1,
          SecCodeCopyGuestWithAttributes(nil, attributes, [], &parent) == errSecSuccess, let parent,
          SecRequirementCreateWithString(rule as CFString, [], &requirement) == errSecSuccess, let requirement,
          SecCodeCheckValidity(parent, [], requirement) == errSecSuccess else { return false }
    return getppid() == pid
}

func loadKey(create: Bool) -> SymmetricKey {
    let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.someone97421.this-is-a-agent.remote-mcp",
        kSecAttrAccount as String: "connector-v1",
    ]
    var query = item
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecSuccess, let data = result as? Data, data.count == 32 {
        return SymmetricKey(data: data)
    }
    // 已迁移的密文缺钥匙时不能创建新钥匙，更不能覆盖原凭据。
    guard create, status == errSecItemNotFound else { exit(3) }
    let key = SymmetricKey(size: .bits256)
    var entry = item
    entry[kSecAttrLabel as String] = "这是一个助手 · 远控 MCP"
    entry[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
    guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { exit(3) }
    return key
}

let args = CommandLine.arguments
guard args.count == 2, trustedParent() else { exit(2) }
let action = args[1]
// 只有本机菜单显式发起的修复允许钥匙串交互，普通请求一律静默。
if action != "authorize" && action != "authorize-create" {
    guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { exit(3) }
}
let input = FileHandle.standardInput.readDataToEndOfFile()
let key = loadKey(create: action == "create" || action == "authorize-create")
do {
    let output: Data
    switch action {
    case "open", "authorize":
        output = try AES.GCM.open(AES.GCM.SealedBox(combined: input), using: key)
    case "create", "seal", "authorize-create":
        guard let combined = try AES.GCM.seal(input, using: key).combined else { exit(4) }
        output = combined
    default: exit(2)
    }
    FileHandle.standardOutput.write(output)
} catch { exit(4) }
