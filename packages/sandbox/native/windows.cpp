#include <windows.h>
#include <aclapi.h>
#include <userenv.h>
#include <objbase.h>
#include <cstdio>
#include <string>
#include <vector>

struct Failure { DWORD code; };
static void check(BOOL ok) { if (!ok) throw Failure{GetLastError()}; }
static void checkStatus(DWORD error) { if (error) throw Failure{error}; }

struct Handle {
    HANDLE value = nullptr;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
    Handle() = default;
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
};

// Merge only this run's unique AppContainer SID with the current directory ACL.
// Re-reading the ACL on removal preserves unrelated grants.
static DWORD modifyGrant(wchar_t* path, PSID sid, DWORD rights, ACCESS_MODE mode) {
    PACL existing = nullptr, updated = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    DWORD error = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        nullptr, nullptr, &existing, nullptr, &descriptor);
    if (error != ERROR_SUCCESS) return error;
    if (!existing) {
        LocalFree(descriptor);
        return ERROR_INVALID_ACL;
    }
    EXPLICIT_ACCESSW entry{};
    entry.grfAccessPermissions = rights;
    entry.grfAccessMode = mode;
    entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
    BuildTrusteeWithSidW(&entry.Trustee, sid);
    error = SetEntriesInAclW(1, &entry, existing, &updated);
    if (!error) {
        error = SetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, updated, nullptr);
    }
    LocalFree(updated);
    LocalFree(descriptor);
    return error;
}

struct Grants {
    std::wstring profile;
    PSID sid = nullptr;
    std::vector<wchar_t*> active;
    ~Grants() {
        for (auto it = active.rbegin(); it != active.rend(); ++it) {
            DWORD error = modifyGrant(*it, sid, 0, REVOKE_ACCESS);
            if (error) std::fwprintf(stderr, L"ACL cleanup failed (%lu)\n", error);
        }
        if (sid) FreeSid(sid);
        if (!profile.empty() && FAILED(DeleteAppContainerProfile(profile.c_str()))) {
            std::fwprintf(stderr, L"AppContainer profile cleanup failed\n");
        }
    }
    void add(wchar_t* root, DWORD mask) {
        checkStatus(modifyGrant(root, sid, mask, GRANT_ACCESS));
        active.push_back(root);
    }
};

static std::wstring quote(const std::wstring& arg) {
    std::wstring out = L"\"";
    size_t slashes = 0;
    for (auto c : arg) {
        if (c == L'\\') { ++slashes; continue; }
        out.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
        out += c;
        slashes = 0;
    }
    return out + std::wstring(2 * slashes, L'\\') + L"\"";
}

struct Attributes {
    std::vector<BYTE> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
    Attributes() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 3, 0, &size);
        storage.resize(size);
        list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        check(InitializeProcThreadAttributeList(list, 3, 0, &size));
    }
    ~Attributes() { DeleteProcThreadAttributeList(list); }
    void set(DWORD_PTR key, void* value, SIZE_T size) {
        check(UpdateProcThreadAttribute(list, 0, key, value, size, nullptr, nullptr));
    }
};

static DWORD run(int argc, wchar_t** argv) {
    if (argc < 6) throw Failure{ERROR_INVALID_PARAMETER};
    const std::wstring mode = argv[1];
    const bool restricted = mode != L"danger-full-access";
    if (restricted && mode != L"workspace-write" && mode != L"read-only") throw Failure{ERROR_INVALID_PARAMETER};
    GUID id{};
    if (FAILED(CoCreateGuid(&id))) throw Failure{ERROR_GEN_FAILURE};
    wchar_t unique[40]{};
    if (!StringFromGUID2(id, unique, 40)) throw Failure{ERROR_GEN_FAILURE};
    std::wstring name = L"OfficeDex.Sandbox." + std::wstring(unique + 1, 36);
    Grants grants;
    if (restricted) {
        HRESULT hr = CreateAppContainerProfile(name.c_str(), L"OfficeDex", L"Temporary sandbox",
            nullptr, 0, &grants.sid);
        if (FAILED(hr)) throw Failure{static_cast<DWORD>(hr)};
        grants.profile = name;
    }
    const DWORD rw = mode == L"workspace-write" ? FILE_GENERIC_WRITE | FILE_DELETE_CHILD : 0;
    grants.active.reserve(3);
    if (restricted) {
        grants.add(argv[2], FILE_GENERIC_READ | FILE_TRAVERSE | rw);
        grants.add(argv[3], FILE_GENERIC_READ | FILE_TRAVERSE | rw);
        grants.add(argv[4], FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
    }

    Handle job;
    job.value = CreateJobObjectW(nullptr, nullptr);
    check(job.value != nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)));
    SECURITY_CAPABILITIES caps{};
    caps.AppContainerSid = grants.sid;
    Attributes attrs;
    if (restricted) attrs.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps));
    attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &job.value, sizeof(job.value));
    // Keep the cancellation pipe private to the helper. Only the result pipes
    // and an empty stdin are inherited by the restricted process.
    Handle input;
    SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
        &inherit, OPEN_EXISTING, 0, nullptr);
    check(input.value != INVALID_HANDLE_VALUE);
    HANDLE pipes[] = {input.value, GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE)};
    for (auto h : pipes) check(SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
    attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, pipes, sizeof(pipes));
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = pipes[0];
    startup.StartupInfo.hStdOutput = pipes[1];
    startup.StartupInfo.hStdError = pipes[2];
    startup.lpAttributeList = attrs.list;
    std::wstring command;
    for (int i = 5; i < argc; ++i) {
        if (i != 5) command += L" ";
        command += quote(argv[i]);
    }
    PROCESS_INFORMATION info{};
    check(CreateProcessW(argv[5], command.data(), nullptr, nullptr, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, argv[2], &startup.StartupInfo, &info));
    Handle process;
    process.value = info.hProcess;
    CloseHandle(info.hThread);
    for (;;) {
        DWORD state = WaitForSingleObject(process.value, 50);
        if (state == WAIT_OBJECT_0) break;
        if (state != WAIT_TIMEOUT) throw Failure{GetLastError()};
        DWORD bytes = 0;
        if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &bytes, nullptr) || bytes) {
            check(TerminateJobObject(job.value, ERROR_CANCELLED));
            break;
        }
    }
    check(TerminateJobObject(job.value, ERROR_CANCELLED));
    check(WaitForSingleObject(process.value, INFINITE) == WAIT_OBJECT_0);
    DWORD code = 0;
    check(GetExitCodeProcess(process.value, &code));
    return code;
}

int wmain(int argc, wchar_t** argv) {
    try { return static_cast<int>(run(argc, argv)); }
    catch (const Failure& error) {
        std::fwprintf(stderr, L"Windows sandbox unavailable (%lu)\n", error.code);
        return 127;
    }
}
