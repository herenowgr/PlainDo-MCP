export const windowsCredentialScript = String.raw`
$ErrorActionPreference = 'Stop'
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class PlainDoCredentials {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential {
        public UInt32 Flags;
        public UInt32 Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public UInt32 CredentialBlobSize;
        public IntPtr CredentialBlob;
        public UInt32 Persist;
        public UInt32 AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    private const UInt32 Generic = 1;
    private const UInt32 LocalMachine = 2;
    private const int NotFound = 1168;

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref Credential credential, UInt32 flags);
    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, UInt32 type, UInt32 flags, out IntPtr credential);
    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, UInt32 type, UInt32 flags);
    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr credential);

    public static void Write(string target, string value) {
        byte[] bytes = Convert.FromBase64String(value);
        GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try {
            var credential = new Credential {
                TargetName = target, Type = Generic, Persist = LocalMachine,
                CredentialBlob = pinned.AddrOfPinnedObject(), CredentialBlobSize = (UInt32)bytes.Length
            };
            if (!CredWrite(ref credential, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            Array.Clear(bytes, 0, bytes.Length);
            pinned.Free();
        }
    }

    public static string Read(string target) {
        IntPtr pointer;
        if (!CredRead(target, Generic, 0, out pointer)) {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return "";
            throw new Win32Exception(error);
        }
        try {
            var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
            byte[] bytes = new byte[credential.CredentialBlobSize];
            try {
                Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
                return Convert.ToBase64String(bytes);
            } finally { Array.Clear(bytes, 0, bytes.Length); }
        } finally { CredFree(pointer); }
    }

    public static void Remove(string target) {
        if (CredDelete(target, Generic, 0)) return;
        int error = Marshal.GetLastWin32Error();
        if (error != NotFound) throw new Win32Exception(error);
    }
}
'@
switch ($request.operation) {
    'write' { [PlainDoCredentials]::Write($request.target, $request.value) }
    'read' { [Console]::Write([PlainDoCredentials]::Read($request.target)) }
    'remove' { [PlainDoCredentials]::Remove($request.target) }
    default { exit 1 }
}
`;

export const macKeychainScript = String.raw`
ObjC.import('Foundation');
ObjC.import('Security');

const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
const query = $.NSMutableDictionary.alloc.init;
query.setObjectForKey($.kSecClassGenericPassword, $.kSecClass);
query.setObjectForKey(request.service, $.kSecAttrService);
query.setObjectForKey(request.account, $.kSecAttrAccount);
query.setObjectForKey(false, $.kSecAttrSynchronizable);

let result;
if (request.operation === 'read') {
  query.setObjectForKey(true, $.kSecReturnData);
  const item = Ref();
  result = $.SecItemCopyMatching(query, item);
  if (result === 0) {
    const secret = ObjC.castRefToObject(item[0]);
    const value = $(ObjC.unwrap(secret.base64EncodedStringWithOptions(0)));
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(value.dataUsingEncoding($.NSUTF8StringEncoding));
  }
} else if (request.operation === 'write') {
  const secret = $.NSData.alloc.initWithBase64EncodedStringOptions(request.value, 0);
  const attributes = query.mutableCopy;
  attributes.setObjectForKey(secret, $.kSecValueData);
  result = $.SecItemAdd(attributes, null);
  if (result === -25299) {
    const changed = $.NSMutableDictionary.alloc.init;
    changed.setObjectForKey(secret, $.kSecValueData);
    result = $.SecItemUpdate(query, changed);
  }
} else if (request.operation === 'remove') {
  result = $.SecItemDelete(query);
}
if (result !== 0 && !(result === -25300 && request.operation !== 'write')) throw new Error('Keychain is unavailable.');
`;
