#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>
#include <aclapi.h>

extern bool knowledge_install_io(void (*open)(void));

// Check SQLite's actual handle, including every journal/WAL/SHM recreation.
static bool private_file(HANDLE file) {
  BY_HANDLE_FILE_INFORMATION info;
  if (GetFileType(file) != FILE_TYPE_DISK ||
      !GetFileInformationByHandle(file, &info) || info.nNumberOfLinks != 1 ||
      (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)))
    return false;

  HANDLE token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  union { TOKEN_USER user; BYTE storage[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]; } user;
  DWORD length;
  BOOL ok = GetTokenInformation(token, TokenUser, &user, sizeof(user), &length);
  CloseHandle(token);
  if (!ok) return false;

  PSECURITY_DESCRIPTOR descriptor = NULL;
  PACL acl = NULL;
  PSID owner = NULL;
  if (GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                      &owner, NULL, &acl, NULL, &descriptor) != ERROR_SUCCESS) return false;
  ok = owner && (EqualSid(owner, user.user.User.Sid) ||
                 IsWellKnownSid(owner, WinBuiltinAdministratorsSid)) &&
       acl && IsValidAcl(acl);
  for (DWORD index = 0; ok && index < acl->AceCount; ++index) {
    void *raw = NULL;
    if (!GetAce(acl, index, &raw)) { ok = FALSE; break; }
    ACCESS_ALLOWED_ACE *ace = raw;
    PSID sid = &ace->SidStart;
    if (ace->Header.AceType == ACCESS_DENIED_ACE_TYPE) continue;
    ok = ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
         (EqualSid(sid, user.user.User.Sid) || IsWellKnownSid(sid, WinLocalSystemSid) ||
          IsWellKnownSid(sid, WinBuiltinAdministratorsSid));
  }
  LocalFree(descriptor);
  return ok != FALSE;
}

static HANDLE WINAPI admitted_open(LPCWSTR name, DWORD access, DWORD share,
    LPSECURITY_ATTRIBUTES security, DWORD creation, DWORD flags, HANDLE template_file) {
  HANDLE file = CreateFileW(name, access | READ_CONTROL, share & ~FILE_SHARE_DELETE,
      security, creation, flags | FILE_FLAG_OPEN_REPARSE_POINT, template_file);
  if (file != INVALID_HANDLE_VALUE && !private_file(file)) {
    CloseHandle(file);
    SetLastError(ERROR_ACCESS_DENIED);
    return INVALID_HANDLE_VALUE;
  }
  return file;
}
#endif

extern void *knowledge_new(void);
extern char *knowledge_dispatch(void *owner, const uint8_t *bytes, size_t length,
                                int32_t *revoked, bool binary);
extern void knowledge_free(char *output);
extern void knowledge_destroy(void *owner);

static napi_value unavailable(napi_env env) {
  napi_throw_error(env, NULL, "unavailable");
  return NULL;
}

static napi_value dispatch(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  size_t argc = 3, length = 0, copied = 0;
  void *owner;
  bool binary = false;
  if (napi_get_cb_info(env, info, &argc, args, NULL, &owner) != napi_ok ||
      (argc != 1 && argc != 2) ||
      napi_is_buffer(env, args[0], &binary) != napi_ok) return unavailable(env);
  void *data = NULL;
  napi_status status;
  if (binary) {
    napi_value backing;
    napi_typedarray_type type;
    size_t offset;
    bool ordinary;
    if (argc != 2 ||
        napi_get_typedarray_info(env, args[0], &type, &length, &data, &backing, &offset) != napi_ok ||
        type != napi_uint8_array || !data || length < 44 || length > 129 * 1024 * 1024 ||
        napi_is_arraybuffer(env, backing, &ordinary) != napi_ok || !ordinary)
      return unavailable(env);
  } else if (napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok ||
             length > 128 * 1024) return unavailable(env);
  char *input = NULL;
  if (!binary) {
    input = malloc(length + 1);
    if (!input) return unavailable(env);
    status = napi_get_value_string_utf8(env, args[0], input, length + 1, &copied);
    if (status != napi_ok || copied != length) {
      free(input);
      return unavailable(env);
    }
    data = input;
  }
  void *revoked = NULL;
  if (argc == 2) {
    napi_typedarray_type type;
    napi_value backing;
    size_t words, offset;
    bool ordinary;
    if (napi_get_typedarray_info(env, args[1], &type, &words, &revoked, &backing, &offset) != napi_ok ||
        type != napi_int32_array || words != 1 || offset != 0 || !revoked ||
        (uintptr_t)revoked % _Alignof(int32_t) != 0 ||
        napi_is_arraybuffer(env, backing, &ordinary) != napi_ok || ordinary) {
      free(input);
      return unavailable(env);
    }
  }
  char *output = knowledge_dispatch(owner, (const uint8_t *)data, length, revoked, binary);
  free(input);
  if (!output) return unavailable(env);
  status = napi_create_string_utf8(env, output, NAPI_AUTO_LENGTH, &result);
  knowledge_free(output);
  return status == napi_ok ? result : unavailable(env);
}

NAPI_MODULE_INIT() {
#ifdef _WIN32
  if (!knowledge_install_io((void (*)(void))admitted_open)) return unavailable(env);
#endif
  void *owner = knowledge_new();
  if (napi_add_env_cleanup_hook(env, knowledge_destroy, owner) != napi_ok) {
    knowledge_destroy(owner);
    return unavailable(env);
  }
  napi_value fn;
  if (napi_create_function(env, "dispatch", NAPI_AUTO_LENGTH, dispatch, owner, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "knowledgeV1", fn) != napi_ok ||
      napi_set_named_property(env, exports, "knowledgeBinaryV1", fn) != napi_ok) {
    return unavailable(env);
  }
  return exports;
}
