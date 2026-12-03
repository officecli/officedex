export namespace appupdate {
	
	export class Asset {
	    url: string;
	    sha256: string;
	    size: number;
	
	    static createFrom(source: any = {}) {
	        return new Asset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.url = source["url"];
	        this.sha256 = source["sha256"];
	        this.size = source["size"];
	    }
	}
	export class ErrorEntry {
	    timestamp: string;
	    manifestUrl: string;
	    message: string;
	    latencyMs: number;
	
	    static createFrom(source: any = {}) {
	        return new ErrorEntry(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.timestamp = source["timestamp"];
	        this.manifestUrl = source["manifestUrl"];
	        this.message = source["message"];
	        this.latencyMs = source["latencyMs"];
	    }
	}
	export class ReleaseInfo {
	    version: string;
	    notes: string;
	    minSupportedVersion: string;
	    mandatory: boolean;
	    publishedAt?: string;
	    assets: Record<string, Asset>;
	
	    static createFrom(source: any = {}) {
	        return new ReleaseInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.version = source["version"];
	        this.notes = source["notes"];
	        this.minSupportedVersion = source["minSupportedVersion"];
	        this.mandatory = source["mandatory"];
	        this.publishedAt = source["publishedAt"];
	        this.assets = this.convertValues(source["assets"], Asset, true);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class Status {
	    currentVersion: string;
	    latestVersion?: string;
	    updateAvailable: boolean;
	    mandatory: boolean;
	    downloading: boolean;
	    downloadedPath?: string;
	    lastCheckedAt?: string;
	    lastError?: string;
	    notes?: string;
	    lastErrors?: ErrorEntry[];
	    updateChannel?: string;
	    manifestUrl?: string;
	
	    static createFrom(source: any = {}) {
	        return new Status(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.currentVersion = source["currentVersion"];
	        this.latestVersion = source["latestVersion"];
	        this.updateAvailable = source["updateAvailable"];
	        this.mandatory = source["mandatory"];
	        this.downloading = source["downloading"];
	        this.downloadedPath = source["downloadedPath"];
	        this.lastCheckedAt = source["lastCheckedAt"];
	        this.lastError = source["lastError"];
	        this.notes = source["notes"];
	        this.lastErrors = this.convertValues(source["lastErrors"], ErrorEntry);
	        this.updateChannel = source["updateChannel"];
	        this.manifestUrl = source["manifestUrl"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace bridge {
	
	export class PlanPptxJSConfirmation {
	    title?: string;
	    message?: string;
	    target?: string;
	    changes?: string[];
	    preserved?: string[];
	
	    static createFrom(source: any = {}) {
	        return new PlanPptxJSConfirmation(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.title = source["title"];
	        this.message = source["message"];
	        this.target = source["target"];
	        this.changes = source["changes"];
	        this.preserved = source["preserved"];
	    }
	}
	export class PlanPptxJSResult {
	    summary: string;
	    source: string;
	    confidence?: string;
	    requires_confirmation?: boolean;
	    confirmation?: PlanPptxJSConfirmation;
	    warnings?: string[];
	
	    static createFrom(source: any = {}) {
	        return new PlanPptxJSResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.summary = source["summary"];
	        this.source = source["source"];
	        this.confidence = source["confidence"];
	        this.requires_confirmation = source["requires_confirmation"];
	        this.confirmation = this.convertValues(source["confirmation"], PlanPptxJSConfirmation);
	        this.warnings = source["warnings"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class TaskStatusResult {
	    last_error?: string;
	    updated_at?: string;
	    task_id: string;
	    session_id: string;
	    status: string;
	    current_question?: number[];
	    current_plan?: number[];
	
	    static createFrom(source: any = {}) {
	        return new TaskStatusResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.last_error = source["last_error"];
	        this.updated_at = source["updated_at"];
	        this.task_id = source["task_id"];
	        this.session_id = source["session_id"];
	        this.status = source["status"];
	        this.current_question = source["current_question"];
	        this.current_plan = source["current_plan"];
	    }
	}

}

export namespace defaultapps {
	
	export class Result {
	    extension: string;
	    isDefault: boolean;
	    error?: string;
	
	    static createFrom(source: any = {}) {
	        return new Result(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.extension = source["extension"];
	        this.isDefault = source["isDefault"];
	        this.error = source["error"];
	    }
	}

}

export namespace diagnostics {
	
	export class BundleItem {
	    path: string;
	    sizeBytes: number;
	    preview?: string;
	    sectionId: string;
	
	    static createFrom(source: any = {}) {
	        return new BundleItem(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.path = source["path"];
	        this.sizeBytes = source["sizeBytes"];
	        this.preview = source["preview"];
	        this.sectionId = source["sectionId"];
	    }
	}
	export class BundleManifest {
	    schemaVersion: number;
	    bundleId: string;
	    items: BundleItem[];
	    truncated: boolean;
	    excludedReasons?: string[];
	
	    static createFrom(source: any = {}) {
	        return new BundleManifest(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.schemaVersion = source["schemaVersion"];
	        this.bundleId = source["bundleId"];
	        this.items = this.convertValues(source["items"], BundleItem);
	        this.truncated = source["truncated"];
	        this.excludedReasons = source["excludedReasons"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace main {
	
	export class AppUpdateCheckResult {
	    release?: appupdate.ReleaseInfo;
	    status: appupdate.Status;
	
	    static createFrom(source: any = {}) {
	        return new AppUpdateCheckResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.release = this.convertValues(source["release"], appupdate.ReleaseInfo);
	        this.status = this.convertValues(source["status"], appupdate.Status);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ArtifactFile {
	    data: number[];
	    sha256: string;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactFile(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.data = source["data"];
	        this.sha256 = source["sha256"];
	    }
	}
	export class ArtifactSuggestionFileInput {
	    suggestionId: string;
	    sourceFile: string;
	    artifactFile: string;
	    expectedSourceSHA256?: string;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactSuggestionFileInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.suggestionId = source["suggestionId"];
	        this.sourceFile = source["sourceFile"];
	        this.artifactFile = source["artifactFile"];
	        this.expectedSourceSHA256 = source["expectedSourceSHA256"];
	    }
	}
	export class CaptureTimelineNodeInput {
	    taskId: string;
	    previewToken: string;
	    sessionId: string;
	    kind: string;
	    seq: number;
	    slide: number;
	    slides: number;
	    label: string;
	    shape?: string;
	    content?: string;
	    withAssets?: boolean;
	    artifactPath?: string;
	
	    static createFrom(source: any = {}) {
	        return new CaptureTimelineNodeInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.kind = source["kind"];
	        this.seq = source["seq"];
	        this.slide = source["slide"];
	        this.slides = source["slides"];
	        this.label = source["label"];
	        this.shape = source["shape"];
	        this.content = source["content"];
	        this.withAssets = source["withAssets"];
	        this.artifactPath = source["artifactPath"];
	    }
	}
	export class ClosePptxEditorInput {
	    previewToken: string;
	    sessionId: string;
	
	    static createFrom(source: any = {}) {
	        return new ClosePptxEditorInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	    }
	}
	export class CloseXlsxEditorInput {
	    previewToken: string;
	    sessionId: string;
	
	    static createFrom(source: any = {}) {
	        return new CloseXlsxEditorInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	    }
	}
	export class CreateWorkbookFromSheetInput {
	    fileName: string;
	    sheetName: string;
	    headers: string[];
	    rows: string[][];
	    workspaceId: string;
	
	    static createFrom(source: any = {}) {
	        return new CreateWorkbookFromSheetInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.fileName = source["fileName"];
	        this.sheetName = source["sheetName"];
	        this.headers = source["headers"];
	        this.rows = source["rows"];
	        this.workspaceId = source["workspaceId"];
	    }
	}
	export class DesktopNotificationInput {
	    title: string;
	    body: string;
	
	    static createFrom(source: any = {}) {
	        return new DesktopNotificationInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.title = source["title"];
	        this.body = source["body"];
	    }
	}
	export class DrawingAsset {
	    digest: string;
	    contentType: string;
	    base64: string;
	
	    static createFrom(source: any = {}) {
	        return new DrawingAsset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.digest = source["digest"];
	        this.contentType = source["contentType"];
	        this.base64 = source["base64"];
	    }
	}
	export class ExportLogsInput {
	    taskId?: string;
	    includeSettings: boolean;
	    includeEvents: boolean;
	    includeLogs: boolean;
	    includeRecent: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ExportLogsInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.includeSettings = source["includeSettings"];
	        this.includeEvents = source["includeEvents"];
	        this.includeLogs = source["includeLogs"];
	        this.includeRecent = source["includeRecent"];
	    }
	}
	export class ExportLogsResult {
	    path: string;
	    manifest: diagnostics.BundleManifest;
	
	    static createFrom(source: any = {}) {
	        return new ExportLogsResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.path = source["path"];
	        this.manifest = this.convertValues(source["manifest"], diagnostics.BundleManifest);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ExportPptxEditorInput {
	    previewToken: string;
	    sessionId: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new ExportPptxEditorInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.revision = source["revision"];
	    }
	}
	export class FileDialogFilter {
	    name: string;
	    extensions: string[];
	
	    static createFrom(source: any = {}) {
	        return new FileDialogFilter(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.name = source["name"];
	        this.extensions = source["extensions"];
	    }
	}
	export class FileDialogOptions {
	    filters?: FileDialogFilter[];
	
	    static createFrom(source: any = {}) {
	        return new FileDialogOptions(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filters = this.convertValues(source["filters"], FileDialogFilter);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class GenerateResult {
	    sourceSHA256?: string;
	    taskId: string;
	    sessionId: string;
	    status: string;
	
	    static createFrom(source: any = {}) {
	        return new GenerateResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceSHA256 = source["sourceSHA256"];
	        this.taskId = source["taskId"];
	        this.sessionId = source["sessionId"];
	        this.status = source["status"];
	    }
	}
	export class HtmlAppFileInput {
	    root: string;
	    files: Record<string, Array<number>>;
	
	    static createFrom(source: any = {}) {
	        return new HtmlAppFileInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.root = source["root"];
	        this.files = source["files"];
	    }
	}
	export class ImportPptxTemplateInput {
	    sourcePath: string;
	    name?: string;
	
	    static createFrom(source: any = {}) {
	        return new ImportPptxTemplateInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourcePath = source["sourcePath"];
	        this.name = source["name"];
	    }
	}
	export class ImportPptxTemplateResult {
	    id: string;
	    name: string;
	    sourceFileName: string;
	    sourceSha256: string;
	    localAssetDir: string;
	    status: string;
	    version: number;
	    createdAt: string;
	    updatedAt: string;
	    pageCount: number;
	    assetCounts: Record<string, number>;
	    warnings: string[];
	
	    static createFrom(source: any = {}) {
	        return new ImportPptxTemplateResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.sourceFileName = source["sourceFileName"];
	        this.sourceSha256 = source["sourceSha256"];
	        this.localAssetDir = source["localAssetDir"];
	        this.status = source["status"];
	        this.version = source["version"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	        this.pageCount = source["pageCount"];
	        this.assetCounts = source["assetCounts"];
	        this.warnings = source["warnings"];
	    }
	}
	export class LivePptxDraft {
	    filePath: string;
	    fileName: string;
	
	    static createFrom(source: any = {}) {
	        return new LivePptxDraft(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	    }
	}
	export class LocalImageData {
	    data: number[];
	    mime: string;
	
	    static createFrom(source: any = {}) {
	        return new LocalImageData(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.data = source["data"];
	        this.mime = source["mime"];
	    }
	}
	export class LocalTextDocument {
	    filePath: string;
	    fileName: string;
	    text: string;
	    truncated: boolean;
	
	    static createFrom(source: any = {}) {
	        return new LocalTextDocument(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	        this.text = source["text"];
	        this.truncated = source["truncated"];
	    }
	}
	export class LoginInput {
	    inviteCode?: string;
	    flowId?: string;
	
	    static createFrom(source: any = {}) {
	        return new LoginInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.inviteCode = source["inviteCode"];
	        this.flowId = source["flowId"];
	    }
	}
	export class LoginURLResult {
	    url: string;
	
	    static createFrom(source: any = {}) {
	        return new LoginURLResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.url = source["url"];
	    }
	}
	export class OfficeProductOutput {
	    id: string;
	    projectId: string;
	    outputType: string;
	    title: string;
	    filePath?: string;
	    version: number;
	    status: string;
	    workbookId?: string;
	    viewIds?: string[];
	    sourceIds?: string[];
	    workbookFingerprint?: string;
	    lineageCapturedAt?: string;
	    manuallyEdited: boolean;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new OfficeProductOutput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.projectId = source["projectId"];
	        this.outputType = source["outputType"];
	        this.title = source["title"];
	        this.filePath = source["filePath"];
	        this.version = source["version"];
	        this.status = source["status"];
	        this.workbookId = source["workbookId"];
	        this.viewIds = source["viewIds"];
	        this.sourceIds = source["sourceIds"];
	        this.workbookFingerprint = source["workbookFingerprint"];
	        this.lineageCapturedAt = source["lineageCapturedAt"];
	        this.manuallyEdited = source["manuallyEdited"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class OfficeProductProject {
	    id: string;
	    name: string;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new OfficeProductProject(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class OfficeProductRefreshPlan {
	    id: string;
	    outputId: string;
	    strategy: string;
	    status: string;
	    changedViews?: string[];
	    preserveManualEdits: boolean;
	    requiresApproval: boolean;
	    attempts: number;
	    error?: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new OfficeProductRefreshPlan(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.outputId = source["outputId"];
	        this.strategy = source["strategy"];
	        this.status = source["status"];
	        this.changedViews = source["changedViews"];
	        this.preserveManualEdits = source["preserveManualEdits"];
	        this.requiresApproval = source["requiresApproval"];
	        this.attempts = source["attempts"];
	        this.error = source["error"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class OfficeProductSource {
	    id: string;
	    workbookId: string;
	    name: string;
	    kind: string;
	    location?: string;
	    lastImportedAt?: string;
	    lastError?: string;
	
	    static createFrom(source: any = {}) {
	        return new OfficeProductSource(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.workbookId = source["workbookId"];
	        this.name = source["name"];
	        this.kind = source["kind"];
	        this.location = source["location"];
	        this.lastImportedAt = source["lastImportedAt"];
	        this.lastError = source["lastError"];
	    }
	}
	export class OfficeProductView {
	    id: string;
	    workbookId: string;
	    sheetName: string;
	    layer: string;
	    range?: string;
	    fingerprint: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new OfficeProductView(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.workbookId = source["workbookId"];
	        this.sheetName = source["sheetName"];
	        this.layer = source["layer"];
	        this.range = source["range"];
	        this.fingerprint = source["fingerprint"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class OpenTimelineNodeInput {
	    taskId: string;
	    nodeId: string;
	
	    static createFrom(source: any = {}) {
	        return new OpenTimelineNodeInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.nodeId = source["nodeId"];
	    }
	}
	export class OutputTypeClassification {
	    available: boolean;
	    documentType: string;
	    confidence: number;
	    reason?: string;
	
	    static createFrom(source: any = {}) {
	        return new OutputTypeClassification(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.available = source["available"];
	        this.documentType = source["documentType"];
	        this.confidence = source["confidence"];
	        this.reason = source["reason"];
	    }
	}
	export class PastedImageInput {
	    dataBase64: string;
	    ext: string;
	
	    static createFrom(source: any = {}) {
	        return new PastedImageInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.dataBase64 = source["dataBase64"];
	        this.ext = source["ext"];
	    }
	}
	export class PeekReportContextResult {
	    requestId: string;
	    errorCode: string;
	    errorMessage: string;
	    runtimeMode: string;
	
	    static createFrom(source: any = {}) {
	        return new PeekReportContextResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.requestId = source["requestId"];
	        this.errorCode = source["errorCode"];
	        this.errorMessage = source["errorMessage"];
	        this.runtimeMode = source["runtimeMode"];
	    }
	}
	export class PlanPptxJSTurn {
	    role: string;
	    content: string;
	
	    static createFrom(source: any = {}) {
	        return new PlanPptxJSTurn(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.role = source["role"];
	        this.content = source["content"];
	    }
	}
	export class PlanPptxJSInput {
	    prompt: string;
	    context: any;
	    history?: PlanPptxJSTurn[];
	
	    static createFrom(source: any = {}) {
	        return new PlanPptxJSInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.prompt = source["prompt"];
	        this.context = source["context"];
	        this.history = this.convertValues(source["history"], PlanPptxJSTurn);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class ReadDrawingAssetInput {
	    assetsDir: string;
	    digest: string;
	
	    static createFrom(source: any = {}) {
	        return new ReadDrawingAssetInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.assetsDir = source["assetsDir"];
	        this.digest = source["digest"];
	    }
	}
	export class ReadEditorDocumentInput {
	    previewToken: string;
	    sessionId: string;
	
	    static createFrom(source: any = {}) {
	        return new ReadEditorDocumentInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	    }
	}
	export class RendererLogInput {
	    source: string;
	    event: string;
	    atMs?: number;
	    details?: Record<string, any>;
	
	    static createFrom(source: any = {}) {
	        return new RendererLogInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.source = source["source"];
	        this.event = source["event"];
	        this.atMs = source["atMs"];
	        this.details = source["details"];
	    }
	}
	export class ReportCapabilityResult {
	    enabled: boolean;
	    reason?: string;
	
	    static createFrom(source: any = {}) {
	        return new ReportCapabilityResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.enabled = source["enabled"];
	        this.reason = source["reason"];
	    }
	}
	export class RespondAnswerInput {
	    questionGroupId?: string;
	    questionId: string;
	    optionId?: string;
	    answer: string;
	    questionIndex?: number;
	
	    static createFrom(source: any = {}) {
	        return new RespondAnswerInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.questionGroupId = source["questionGroupId"];
	        this.questionId = source["questionId"];
	        this.optionId = source["optionId"];
	        this.answer = source["answer"];
	        this.questionIndex = source["questionIndex"];
	    }
	}
	export class RespondInput {
	    taskId: string;
	    questionId?: string;
	    optionId?: string;
	    answer?: string;
	    answers?: RespondAnswerInput[];
	
	    static createFrom(source: any = {}) {
	        return new RespondInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.questionId = source["questionId"];
	        this.optionId = source["optionId"];
	        this.answer = source["answer"];
	        this.answers = this.convertValues(source["answers"], RespondAnswerInput);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ResumeFromTimelineNodeInput {
	    taskId: string;
	    nodeId: string;
	    artifactPath?: string;
	
	    static createFrom(source: any = {}) {
	        return new ResumeFromTimelineNodeInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.nodeId = source["nodeId"];
	        this.artifactPath = source["artifactPath"];
	    }
	}
	export class ResumeFromTimelineNodeResult {
	    node: timeline.Node;
	    manifestRestored: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ResumeFromTimelineNodeResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.node = this.convertValues(source["node"], timeline.Node);
	        this.manifestRestored = source["manifestRestored"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class RuntimeUpdateCheckResult {
	    latest?: runtime.LatestRelease;
	    status: types.RuntimeStatus;
	
	    static createFrom(source: any = {}) {
	        return new RuntimeUpdateCheckResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.latest = this.convertValues(source["latest"], runtime.LatestRelease);
	        this.status = this.convertValues(source["status"], types.RuntimeStatus);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SaveDocxInput {
	    dataBase64: string;
	    fileName: string;
	    previewToken: string;
	    expectedSHA256?: string;
	    saveAsCopy?: boolean;
	    recoveryOnly?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new SaveDocxInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.dataBase64 = source["dataBase64"];
	        this.fileName = source["fileName"];
	        this.previewToken = source["previewToken"];
	        this.expectedSHA256 = source["expectedSHA256"];
	        this.saveAsCopy = source["saveAsCopy"];
	        this.recoveryOnly = source["recoveryOnly"];
	    }
	}
	export class SaveDocxResult {
	    filePath: string;
	    sha256: string;
	
	    static createFrom(source: any = {}) {
	        return new SaveDocxResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.sha256 = source["sha256"];
	    }
	}
	export class SavePptxEditorAssetInput {
	    previewToken: string;
	    sessionId: string;
	    relativePath: string;
	    contentType: string;
	    dataBase64: string;
	
	    static createFrom(source: any = {}) {
	        return new SavePptxEditorAssetInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.relativePath = source["relativePath"];
	        this.contentType = source["contentType"];
	        this.dataBase64 = source["dataBase64"];
	    }
	}
	export class SavePptxEditorSnapshotInput {
	    previewToken: string;
	    sessionId: string;
	    contentBase64: string;
	    baseRevision: number;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new SavePptxEditorSnapshotInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.contentBase64 = source["contentBase64"];
	        this.baseRevision = source["baseRevision"];
	        this.revision = source["revision"];
	    }
	}
	export class SavePptxEditorVideoInput {
	    previewToken: string;
	    sessionId: string;
	    revision: number;
	    fileName: string;
	    contentBase64: string;
	
	    static createFrom(source: any = {}) {
	        return new SavePptxEditorVideoInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.revision = source["revision"];
	        this.fileName = source["fileName"];
	        this.contentBase64 = source["contentBase64"];
	    }
	}
	export class SavePptxInput {
	    dataBase64: string;
	    fileName: string;
	    targetFilePath?: string;
	
	    static createFrom(source: any = {}) {
	        return new SavePptxInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.dataBase64 = source["dataBase64"];
	        this.fileName = source["fileName"];
	        this.targetFilePath = source["targetFilePath"];
	    }
	}
	export class SaveXlsxEditorInput {
	    previewToken: string;
	    sessionId: string;
	    modocContent: string;
	    managedSheets?: xlsxeditor.ManagedSheet[];
	
	    static createFrom(source: any = {}) {
	        return new SaveXlsxEditorInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.modocContent = source["modocContent"];
	        this.managedSheets = this.convertValues(source["managedSheets"], xlsxeditor.ManagedSheet);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class StageXlsxEditorImageInput {
	    previewToken: string;
	    sessionId: string;
	    filePath?: string;
	    dataBase64?: string;
	    mime?: string;
	    sheetName: string;
	    row: number;
	    column: number;
	    statusColumn: number;
	
	    static createFrom(source: any = {}) {
	        return new StageXlsxEditorImageInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.previewToken = source["previewToken"];
	        this.sessionId = source["sessionId"];
	        this.filePath = source["filePath"];
	        this.dataBase64 = source["dataBase64"];
	        this.mime = source["mime"];
	        this.sheetName = source["sheetName"];
	        this.row = source["row"];
	        this.column = source["column"];
	        this.statusColumn = source["statusColumn"];
	    }
	}
	export class SubmitReportInput {
	    taskId?: string;
	    description: string;
	    contactEmail?: string;
	
	    static createFrom(source: any = {}) {
	        return new SubmitReportInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.description = source["description"];
	        this.contactEmail = source["contactEmail"];
	    }
	}
	export class SubmitReportResult {
	    ticketId?: string;
	    viewUrl?: string;
	    requestId?: string;
	    uploaded: boolean;
	    fallbackReason?: string;
	
	    static createFrom(source: any = {}) {
	        return new SubmitReportResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ticketId = source["ticketId"];
	        this.viewUrl = source["viewUrl"];
	        this.requestId = source["requestId"];
	        this.uploaded = source["uploaded"];
	        this.fallbackReason = source["fallbackReason"];
	    }
	}
	export class TimelineDeck {
	    nodeId: string;
	    filePath: string;
	    fileName: string;
	
	    static createFrom(source: any = {}) {
	        return new TimelineDeck(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.nodeId = source["nodeId"];
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	    }
	}
	export class TimelineSnapshot {
	    nodeId: string;
	    content: number[];
	    assets?: timeline.Asset[];
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new TimelineSnapshot(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.nodeId = source["nodeId"];
	        this.content = source["content"];
	        this.assets = this.convertValues(source["assets"], timeline.Asset);
	        this.revision = source["revision"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class TimelineState {
	    nodes: timeline.Node[];
	    headId: string;
	
	    static createFrom(source: any = {}) {
	        return new TimelineState(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.nodes = this.convertValues(source["nodes"], timeline.Node);
	        this.headId = source["headId"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace onboarding {
	
	export class State {
	    version: number;
	    status: string;
	    step: string;
	    startMode: string;
	
	    static createFrom(source: any = {}) {
	        return new State(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.version = source["version"];
	        this.status = source["status"];
	        this.step = source["step"];
	        this.startMode = source["startMode"];
	    }
	}

}

export namespace pptxeditor {
	
	export class Asset {
	    path: string;
	    contentType: string;
	    data: number[];
	
	    static createFrom(source: any = {}) {
	        return new Asset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.path = source["path"];
	        this.contentType = source["contentType"];
	        this.data = source["data"];
	    }
	}
	export class PrepareResult {
	    sessionId: string;
	    fileId: string;
	    title: string;
	    sourceFileName: string;
	    content: number[];
	    documentRevision: number;
	    assets?: Asset[];
	
	    static createFrom(source: any = {}) {
	        return new PrepareResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sessionId = source["sessionId"];
	        this.fileId = source["fileId"];
	        this.title = source["title"];
	        this.sourceFileName = source["sourceFileName"];
	        this.content = source["content"];
	        this.documentRevision = source["documentRevision"];
	        this.assets = this.convertValues(source["assets"], Asset);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SaveAssetResult {
	    resourceUri: string;
	    digest: string;
	    resourceSize: number;
	    contentType: string;
	    extension: string;
	
	    static createFrom(source: any = {}) {
	        return new SaveAssetResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.resourceUri = source["resourceUri"];
	        this.digest = source["digest"];
	        this.resourceSize = source["resourceSize"];
	        this.contentType = source["contentType"];
	        this.extension = source["extension"];
	    }
	}
	export class SaveResult {
	    filePath: string;
	    revision: number;
	
	    static createFrom(source: any = {}) {
	        return new SaveResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.revision = source["revision"];
	    }
	}
	export class VideoSaveResult {
	    filePath: string;
	    fileName: string;
	
	    static createFrom(source: any = {}) {
	        return new VideoSaveResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	    }
	}

}

export namespace runtime {
	
	export class LatestRelease {
	    version: string;
	    assetUrl: string;
	    assetName: string;
	    size: number;
	
	    static createFrom(source: any = {}) {
	        return new LatestRelease(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.version = source["version"];
	        this.assetUrl = source["assetUrl"];
	        this.assetName = source["assetName"];
	        this.size = source["size"];
	    }
	}

}

export namespace settings {
	
	export class GenerateDefaultsPatch {
	    documentType?: string;
	    enableImages?: boolean;
	    enableWebSearch?: boolean;
	    imageQuality?: string;
	
	    static createFrom(source: any = {}) {
	        return new GenerateDefaultsPatch(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.documentType = source["documentType"];
	        this.enableImages = source["enableImages"];
	        this.enableWebSearch = source["enableWebSearch"];
	        this.imageQuality = source["imageQuality"];
	    }
	}
	export class Patch {
	    updateChannel?: string;
	    defaults?: GenerateDefaultsPatch;
	    workspaceDir?: string;
	    outputDir?: string;
	    bridgeBinaryPath?: string;
	    llmProvider?: types.LlmProvider;
	    onboardingCompletedAt?: string;
	    supportReportEndpoint?: string;
	    supportReportToken?: string;
	    proxy?: types.ProxySettings;
	    imageWatermark?: types.ImageWatermarkSettings;
	    waiting2048Enabled?: boolean;
	    usageAnalyticsEnabled?: boolean;
	    clearLlmProvider?: boolean;
	    clearProxy?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new Patch(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.updateChannel = source["updateChannel"];
	        this.defaults = this.convertValues(source["defaults"], GenerateDefaultsPatch);
	        this.workspaceDir = source["workspaceDir"];
	        this.outputDir = source["outputDir"];
	        this.bridgeBinaryPath = source["bridgeBinaryPath"];
	        this.llmProvider = this.convertValues(source["llmProvider"], types.LlmProvider);
	        this.onboardingCompletedAt = source["onboardingCompletedAt"];
	        this.supportReportEndpoint = source["supportReportEndpoint"];
	        this.supportReportToken = source["supportReportToken"];
	        this.proxy = this.convertValues(source["proxy"], types.ProxySettings);
	        this.imageWatermark = this.convertValues(source["imageWatermark"], types.ImageWatermarkSettings);
	        this.waiting2048Enabled = source["waiting2048Enabled"];
	        this.usageAnalyticsEnabled = source["usageAnalyticsEnabled"];
	        this.clearLlmProvider = source["clearLlmProvider"];
	        this.clearProxy = source["clearProxy"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}

}

export namespace timeline {
	
	export class Asset {
	    path: string;
	    contentType: string;
	    data: number[];
	
	    static createFrom(source: any = {}) {
	        return new Asset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.path = source["path"];
	        this.contentType = source["contentType"];
	        this.data = source["data"];
	    }
	}
	export class Node {
	    id: string;
	    parentId?: string;
	    kind: string;
	    seq?: number;
	    shape?: string;
	    slide?: number;
	    slides?: number;
	    label: string;
	    createdAt: string;
	
	    static createFrom(source: any = {}) {
	        return new Node(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.parentId = source["parentId"];
	        this.kind = source["kind"];
	        this.seq = source["seq"];
	        this.shape = source["shape"];
	        this.slide = source["slide"];
	        this.slides = source["slides"];
	        this.label = source["label"];
	        this.createdAt = source["createdAt"];
	    }
	}

}

export namespace types {
	
	export class ActivityRecord {
	    id: string;
	    activityStreamId: string;
	    sourceConversationId: string;
	    taskId: string;
	    ordinal: number;
	    kind: string;
	    eventId?: string;
	    eventType: string;
	    payloadJson: string;
	    createdAt: string;
	
	    static createFrom(source: any = {}) {
	        return new ActivityRecord(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.activityStreamId = source["activityStreamId"];
	        this.sourceConversationId = source["sourceConversationId"];
	        this.taskId = source["taskId"];
	        this.ordinal = source["ordinal"];
	        this.kind = source["kind"];
	        this.eventId = source["eventId"];
	        this.eventType = source["eventType"];
	        this.payloadJson = source["payloadJson"];
	        this.createdAt = source["createdAt"];
	    }
	}
	export class ActivityPage {
	    items: ActivityRecord[];
	    nextCursor?: string;
	
	    static createFrom(source: any = {}) {
	        return new ActivityPage(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.items = this.convertValues(source["items"], ActivityRecord);
	        this.nextCursor = source["nextCursor"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class Artifact {
	    taskId?: string;
	    fileID?: string;
	    filePath: string;
	    fileName: string;
	    documentType: string;
	    previewUrl?: string;
	    editUrl?: string;
	    syncedAt?: string;
	
	    static createFrom(source: any = {}) {
	        return new Artifact(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.fileID = source["fileID"];
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	        this.documentType = source["documentType"];
	        this.previewUrl = source["previewUrl"];
	        this.editUrl = source["editUrl"];
	        this.syncedAt = source["syncedAt"];
	    }
	}
	export class ArtifactStageBlockTarget {
	    block_id: string;
	    block_kind: string;
	    path: number[];
	    text_sha256: string;
	    paragraph_hint: number;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageBlockTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.block_id = source["block_id"];
	        this.block_kind = source["block_kind"];
	        this.path = source["path"];
	        this.text_sha256 = source["text_sha256"];
	        this.paragraph_hint = source["paragraph_hint"];
	    }
	}
	export class ArtifactStageFrameTarget {
	    kind: string;
	    index?: number;
	    start?: number;
	    end?: number;
	    frame_count?: number;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageFrameTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kind = source["kind"];
	        this.index = source["index"];
	        this.start = source["start"];
	        this.end = source["end"];
	        this.frame_count = source["frame_count"];
	    }
	}
	export class ArtifactStageRegionTarget {
	    x: number;
	    y: number;
	    width: number;
	    height: number;
	    frames?: ArtifactStageFrameTarget;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageRegionTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.x = source["x"];
	        this.y = source["y"];
	        this.width = source["width"];
	        this.height = source["height"];
	        this.frames = this.convertValues(source["frames"], ArtifactStageFrameTarget);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ArtifactStageRangeTarget {
	    sheet_id: string;
	    sheet_name?: string;
	    a1: string;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageRangeTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sheet_id = source["sheet_id"];
	        this.sheet_name = source["sheet_name"];
	        this.a1 = source["a1"];
	    }
	}
	export class ArtifactStageScope {
	    kind: string;
	    block?: ArtifactStageBlockTarget;
	    range?: ArtifactStageRangeTarget;
	    region?: ArtifactStageRegionTarget;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageScope(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.kind = source["kind"];
	        this.block = this.convertValues(source["block"], ArtifactStageBlockTarget);
	        this.range = this.convertValues(source["range"], ArtifactStageRangeTarget);
	        this.region = this.convertValues(source["region"], ArtifactStageRegionTarget);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ArtifactStageTarget {
	    artifact_id: string;
	    artifact_path: string;
	    document_type: string;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageTarget(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.artifact_id = source["artifact_id"];
	        this.artifact_path = source["artifact_path"];
	        this.document_type = source["document_type"];
	    }
	}
	export class ArtifactStageEnvelope {
	    version: number;
	    action: string;
	    instruction: string;
	    cost_class: string;
	    idempotency_key: string;
	    expected_sha256: string;
	    write_mode: string;
	    target: ArtifactStageTarget;
	    scope: ArtifactStageScope;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageEnvelope(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.version = source["version"];
	        this.action = source["action"];
	        this.instruction = source["instruction"];
	        this.cost_class = source["cost_class"];
	        this.idempotency_key = source["idempotency_key"];
	        this.expected_sha256 = source["expected_sha256"];
	        this.write_mode = source["write_mode"];
	        this.target = this.convertValues(source["target"], ArtifactStageTarget);
	        this.scope = this.convertValues(source["scope"], ArtifactStageScope);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ArtifactStageEditInput {
	    artifact_stage: ArtifactStageEnvelope;
	    workspaceId?: string;
	    noProject?: boolean;
	    conversationId?: string;
	    parentTaskId?: string;
	
	    static createFrom(source: any = {}) {
	        return new ArtifactStageEditInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.artifact_stage = this.convertValues(source["artifact_stage"], ArtifactStageEnvelope);
	        this.workspaceId = source["workspaceId"];
	        this.noProject = source["noProject"];
	        this.conversationId = source["conversationId"];
	        this.parentTaskId = source["parentTaskId"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	
	
	
	
	
	export class BridgeEvent {
	    event_id?: string;
	    session_id?: string;
	    request_id?: string;
	    task_id?: string;
	    run_id?: string;
	    step_id?: string;
	    type: string;
	    ts?: string;
	    payload?: Record<string, any>;
	
	    static createFrom(source: any = {}) {
	        return new BridgeEvent(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.event_id = source["event_id"];
	        this.session_id = source["session_id"];
	        this.request_id = source["request_id"];
	        this.task_id = source["task_id"];
	        this.run_id = source["run_id"];
	        this.step_id = source["step_id"];
	        this.type = source["type"];
	        this.ts = source["ts"];
	        this.payload = source["payload"];
	    }
	}
	export class ProviderSnapshot {
	    type: string;
	    baseUrlHost: string;
	    model: string;
	    apiKeyMasked: string;
	    apiKeyLength: number;
	
	    static createFrom(source: any = {}) {
	        return new ProviderSnapshot(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.type = source["type"];
	        this.baseUrlHost = source["baseUrlHost"];
	        this.model = source["model"];
	        this.apiKeyMasked = source["apiKeyMasked"];
	        this.apiKeyLength = source["apiKeyLength"];
	    }
	}
	export class BridgeRuntimeSnapshot {
	    runtimeMode: string;
	    provider?: ProviderSnapshot;
	    binaryPath: string;
	    resolvedAt?: string;
	    envApplied: boolean;
	    proxyHost?: string;
	
	    static createFrom(source: any = {}) {
	        return new BridgeRuntimeSnapshot(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.runtimeMode = source["runtimeMode"];
	        this.provider = this.convertValues(source["provider"], ProviderSnapshot);
	        this.binaryPath = source["binaryPath"];
	        this.resolvedAt = source["resolvedAt"];
	        this.envApplied = source["envApplied"];
	        this.proxyHost = source["proxyHost"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class CreateImageTemplatePublishRequestInput {
	    privateTemplateID: number;
	    provenanceID?: number;
	    requestID?: string;
	    submitterNote?: string;
	
	    static createFrom(source: any = {}) {
	        return new CreateImageTemplatePublishRequestInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.privateTemplateID = source["privateTemplateID"];
	        this.provenanceID = source["provenanceID"];
	        this.requestID = source["requestID"];
	        this.submitterNote = source["submitterNote"];
	    }
	}
	export class ImagePromptSlot {
	    key: string;
	    label: string;
	    defaultValue?: string;
	    helpText?: string;
	    required?: boolean;
	    multiline?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ImagePromptSlot(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.key = source["key"];
	        this.label = source["label"];
	        this.defaultValue = source["defaultValue"];
	        this.helpText = source["helpText"];
	        this.required = source["required"];
	        this.multiline = source["multiline"];
	    }
	}
	export class CreateUserImageTemplateInput {
	    sourceTemplateID?: number;
	    slug: string;
	    title: string;
	    description?: string;
	    promptPreset?: string;
	    tags?: string[];
	    slots?: ImagePromptSlot[];
	    sortOrder?: number;
	
	    static createFrom(source: any = {}) {
	        return new CreateUserImageTemplateInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sourceTemplateID = source["sourceTemplateID"];
	        this.slug = source["slug"];
	        this.title = source["title"];
	        this.description = source["description"];
	        this.promptPreset = source["promptPreset"];
	        this.tags = source["tags"];
	        this.slots = this.convertValues(source["slots"], ImagePromptSlot);
	        this.sortOrder = source["sortOrder"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class CreditStatus {
	    mode: string;
	    accessMode: string;
	    planName: string;
	    paidEntitlement: boolean;
	    hostedCreditBalance?: number;
	    anonymousCreditAvailable?: number;
	    anonymousCreditReserved?: number;
	    anonymousCreditBalance?: number;
	    rewardRemaining: number;
	    paidKeyPrefix: string;
	    paidKeyTotal: number;
	    paidKeyUsed: number;
	    paidKeyRemaining: number;
	    raw: string;
	
	    static createFrom(source: any = {}) {
	        return new CreditStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.mode = source["mode"];
	        this.accessMode = source["accessMode"];
	        this.planName = source["planName"];
	        this.paidEntitlement = source["paidEntitlement"];
	        this.hostedCreditBalance = source["hostedCreditBalance"];
	        this.anonymousCreditAvailable = source["anonymousCreditAvailable"];
	        this.anonymousCreditReserved = source["anonymousCreditReserved"];
	        this.anonymousCreditBalance = source["anonymousCreditBalance"];
	        this.rewardRemaining = source["rewardRemaining"];
	        this.paidKeyPrefix = source["paidKeyPrefix"];
	        this.paidKeyTotal = source["paidKeyTotal"];
	        this.paidKeyUsed = source["paidKeyUsed"];
	        this.paidKeyRemaining = source["paidKeyRemaining"];
	        this.raw = source["raw"];
	    }
	}
	export class DocumentActivityListInput {
	    documentId: string;
	    limit?: number;
	    cursor?: string;
	
	    static createFrom(source: any = {}) {
	        return new DocumentActivityListInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.documentId = source["documentId"];
	        this.limit = source["limit"];
	        this.cursor = source["cursor"];
	    }
	}
	export class DocumentListInput {
	    workspaceId?: string;
	    limit?: number;
	    cursor?: string;
	
	    static createFrom(source: any = {}) {
	        return new DocumentListInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.workspaceId = source["workspaceId"];
	        this.limit = source["limit"];
	        this.cursor = source["cursor"];
	    }
	}
	export class DocumentRecord {
	    id: string;
	    filePath: string;
	    fileName: string;
	    documentType: string;
	    currentArtifactTaskId?: string;
	    workspaceId?: string;
	    createdAt: string;
	    updatedAt: string;
	    migrationSource: string;
	    pinned: boolean;
	
	    static createFrom(source: any = {}) {
	        return new DocumentRecord(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	        this.documentType = source["documentType"];
	        this.currentArtifactTaskId = source["currentArtifactTaskId"];
	        this.workspaceId = source["workspaceId"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	        this.migrationSource = source["migrationSource"];
	        this.pinned = source["pinned"];
	    }
	}
	export class DocumentPage {
	    items: DocumentRecord[];
	    nextCursor?: string;
	
	    static createFrom(source: any = {}) {
	        return new DocumentPage(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.items = this.convertValues(source["items"], DocumentRecord);
	        this.nextCursor = source["nextCursor"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class FolderRecord {
	    id: string;
	    name: string;
	    path: string;
	    isDefault?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new FolderRecord(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.name = source["name"];
	        this.path = source["path"];
	        this.isDefault = source["isDefault"];
	    }
	}
	export class GenerateDefaults {
	    documentType: string;
	    enableImages: boolean;
	    enableWebSearch: boolean;
	    imageQuality: string;
	
	    static createFrom(source: any = {}) {
	        return new GenerateDefaults(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.documentType = source["documentType"];
	        this.enableImages = source["enableImages"];
	        this.enableWebSearch = source["enableWebSearch"];
	        this.imageQuality = source["imageQuality"];
	    }
	}
	export class ImageWatermarkGenerateOptions {
	    apply: boolean;
	    paidEntitlement: boolean;
	    canDisable: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ImageWatermarkGenerateOptions(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.apply = source["apply"];
	        this.paidEntitlement = source["paidEntitlement"];
	        this.canDisable = source["canDisable"];
	    }
	}
	export class GenerateInput {
	    resumeCheckpoint?: string;
	    documentType: string;
	    topic: string;
	    outputFileName?: string;
	    prompt: string;
	    workspaceId?: string;
	    noProject?: boolean;
	    conversationId?: string;
	    parentTaskId?: string;
	    runtimeMode?: string;
	    generationMode?: string;
	    promptTemplateId?: string;
	    sourceFile?: string;
	    referenceImages?: string[];
	    imageRatio?: string;
	    imageSize?: string;
	    imageStyle?: string;
	    fps?: number;
	    imageWatermark?: ImageWatermarkGenerateOptions;
	    outputDir?: string;
	    publish?: boolean;
	    enableImages?: boolean;
	    enableWebSearch?: boolean;
	    imageQuality?: string;
	    localPreview?: boolean;
	    pptxBackend?: string;
	    pptxWorkflow?: string;
	    templateId?: string;
	    templateVersion?: number;
	    templateAssetDir?: string;
	
	    static createFrom(source: any = {}) {
	        return new GenerateInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.resumeCheckpoint = source["resumeCheckpoint"];
	        this.documentType = source["documentType"];
	        this.topic = source["topic"];
	        this.outputFileName = source["outputFileName"];
	        this.prompt = source["prompt"];
	        this.workspaceId = source["workspaceId"];
	        this.noProject = source["noProject"];
	        this.conversationId = source["conversationId"];
	        this.parentTaskId = source["parentTaskId"];
	        this.runtimeMode = source["runtimeMode"];
	        this.generationMode = source["generationMode"];
	        this.promptTemplateId = source["promptTemplateId"];
	        this.sourceFile = source["sourceFile"];
	        this.referenceImages = source["referenceImages"];
	        this.imageRatio = source["imageRatio"];
	        this.imageSize = source["imageSize"];
	        this.imageStyle = source["imageStyle"];
	        this.fps = source["fps"];
	        this.imageWatermark = this.convertValues(source["imageWatermark"], ImageWatermarkGenerateOptions);
	        this.outputDir = source["outputDir"];
	        this.publish = source["publish"];
	        this.enableImages = source["enableImages"];
	        this.enableWebSearch = source["enableWebSearch"];
	        this.imageQuality = source["imageQuality"];
	        this.localPreview = source["localPreview"];
	        this.pptxBackend = source["pptxBackend"];
	        this.pptxWorkflow = source["pptxWorkflow"];
	        this.templateId = source["templateId"];
	        this.templateVersion = source["templateVersion"];
	        this.templateAssetDir = source["templateAssetDir"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	
	export class ImagePromptTemplate {
	    id: number;
	    ownerUserID?: number;
	    visibility?: string;
	    slug: string;
	    title: string;
	    description: string;
	    promptPreset: string;
	    thumbnailUrl?: string;
	    sortOrder: number;
	    enabled: boolean;
	    tags?: string[];
	    slots?: ImagePromptSlot[];
	
	    static createFrom(source: any = {}) {
	        return new ImagePromptTemplate(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.ownerUserID = source["ownerUserID"];
	        this.visibility = source["visibility"];
	        this.slug = source["slug"];
	        this.title = source["title"];
	        this.description = source["description"];
	        this.promptPreset = source["promptPreset"];
	        this.thumbnailUrl = source["thumbnailUrl"];
	        this.sortOrder = source["sortOrder"];
	        this.enabled = source["enabled"];
	        this.tags = source["tags"];
	        this.slots = this.convertValues(source["slots"], ImagePromptSlot);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ImageTemplatePublishRequest {
	    id: number;
	    privateTemplateID: number;
	    requesterUserID?: number;
	    provenanceID: number;
	    status: string;
	    submitterNote?: string;
	    publicTemplateID?: number;
	    createdAt?: string;
	    updatedAt?: string;
	
	    static createFrom(source: any = {}) {
	        return new ImageTemplatePublishRequest(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.privateTemplateID = source["privateTemplateID"];
	        this.requesterUserID = source["requesterUserID"];
	        this.provenanceID = source["provenanceID"];
	        this.status = source["status"];
	        this.submitterNote = source["submitterNote"];
	        this.publicTemplateID = source["publicTemplateID"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	
	export class ImageWatermarkSettings {
	    showWatermark: boolean;
	    preferenceSource?: string;
	
	    static createFrom(source: any = {}) {
	        return new ImageWatermarkSettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.showWatermark = source["showWatermark"];
	        this.preferenceSource = source["preferenceSource"];
	    }
	}
	export class InviteInfo {
	    invite_code: string;
	
	    static createFrom(source: any = {}) {
	        return new InviteInfo(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.invite_code = source["invite_code"];
	    }
	}
	export class LlmProvider {
	    type: string;
	    baseUrl: string;
	    apiKey: string;
	    model: string;
	
	    static createFrom(source: any = {}) {
	        return new LlmProvider(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.type = source["type"];
	        this.baseUrl = source["baseUrl"];
	        this.apiKey = source["apiKey"];
	        this.model = source["model"];
	    }
	}
	export class ModifyInput {
	    documentType: string;
	    workspaceId?: string;
	    noProject?: boolean;
	    conversationId?: string;
	    parentTaskId?: string;
	    sourceFile: string;
	    prompt: string;
	    language?: string;
	    style?: string;
	    outputDir?: string;
	
	    static createFrom(source: any = {}) {
	        return new ModifyInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.documentType = source["documentType"];
	        this.workspaceId = source["workspaceId"];
	        this.noProject = source["noProject"];
	        this.conversationId = source["conversationId"];
	        this.parentTaskId = source["parentTaskId"];
	        this.sourceFile = source["sourceFile"];
	        this.prompt = source["prompt"];
	        this.language = source["language"];
	        this.style = source["style"];
	        this.outputDir = source["outputDir"];
	    }
	}
	export class PreviewGrant {
	    token: string;
	    fileName: string;
	    documentType: string;
	
	    static createFrom(source: any = {}) {
	        return new PreviewGrant(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.token = source["token"];
	        this.fileName = source["fileName"];
	        this.documentType = source["documentType"];
	    }
	}
	
	export class ProxySettings {
	    enabled: boolean;
	    url: string;
	
	    static createFrom(source: any = {}) {
	        return new ProxySettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.enabled = source["enabled"];
	        this.url = source["url"];
	    }
	}
	export class ProviderTestInput {
	    useProviderOverride: boolean;
	    llmProvider?: LlmProvider;
	    useProxyOverride: boolean;
	    proxy?: ProxySettings;
	    allowPaidOfficialProbe?: boolean;
	
	    static createFrom(source: any = {}) {
	        return new ProviderTestInput(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.useProviderOverride = source["useProviderOverride"];
	        this.llmProvider = this.convertValues(source["llmProvider"], LlmProvider);
	        this.useProxyOverride = source["useProxyOverride"];
	        this.proxy = this.convertValues(source["proxy"], ProxySettings);
	        this.allowPaidOfficialProbe = source["allowPaidOfficialProbe"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class ProviderTestResult {
	    ok: boolean;
	    httpStatus: number;
	    latencyMs: number;
	    url: string;
	    error?: string;
	    responseMessage?: string;
	    unavailable?: boolean;
	    probeType?: string;
	
	    static createFrom(source: any = {}) {
	        return new ProviderTestResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.ok = source["ok"];
	        this.httpStatus = source["httpStatus"];
	        this.latencyMs = source["latencyMs"];
	        this.url = source["url"];
	        this.error = source["error"];
	        this.responseMessage = source["responseMessage"];
	        this.unavailable = source["unavailable"];
	        this.probeType = source["probeType"];
	    }
	}
	
	export class RecentFile {
	    filePath: string;
	    fileName: string;
	    documentType: string;
	    source: string;
	    workspaceId?: string;
	    taskId?: string;
	    conversationId?: string;
	    lastOpenedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new RecentFile(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	        this.fileName = source["fileName"];
	        this.documentType = source["documentType"];
	        this.source = source["source"];
	        this.workspaceId = source["workspaceId"];
	        this.taskId = source["taskId"];
	        this.conversationId = source["conversationId"];
	        this.lastOpenedAt = source["lastOpenedAt"];
	    }
	}
	export class RedeemResult {
	    code: string;
	    credit_amount: number;
	    new_balance: number;
	    redeemed_at: string;
	    expires_at?: string;
	
	    static createFrom(source: any = {}) {
	        return new RedeemResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.code = source["code"];
	        this.credit_amount = source["credit_amount"];
	        this.new_balance = source["new_balance"];
	        this.redeemed_at = source["redeemed_at"];
	        this.expires_at = source["expires_at"];
	    }
	}
	export class RunRecord {
	    id: string;
	    documentId?: string;
	    activityStreamId: string;
	    sourceConversationId: string;
	    parentRunId?: string;
	    status: string;
	    documentType?: string;
	    sourceFile?: string;
	    createdAt: string;
	    updatedAt: string;
	
	    static createFrom(source: any = {}) {
	        return new RunRecord(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.documentId = source["documentId"];
	        this.activityStreamId = source["activityStreamId"];
	        this.sourceConversationId = source["sourceConversationId"];
	        this.parentRunId = source["parentRunId"];
	        this.status = source["status"];
	        this.documentType = source["documentType"];
	        this.sourceFile = source["sourceFile"];
	        this.createdAt = source["createdAt"];
	        this.updatedAt = source["updatedAt"];
	    }
	}
	export class RuntimeStatus {
	    installed: boolean;
	    currentVersion?: string;
	    latestVersion?: string;
	    lastCheckedAt?: string;
	    manualPath?: string;
	    resolvedBinaryPath?: string;
	    updating: boolean;
	    lastError?: string;
	
	    static createFrom(source: any = {}) {
	        return new RuntimeStatus(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.installed = source["installed"];
	        this.currentVersion = source["currentVersion"];
	        this.latestVersion = source["latestVersion"];
	        this.lastCheckedAt = source["lastCheckedAt"];
	        this.manualPath = source["manualPath"];
	        this.resolvedBinaryPath = source["resolvedBinaryPath"];
	        this.updating = source["updating"];
	        this.lastError = source["lastError"];
	    }
	}
	export class TaskHistoryEntry {
	    taskId: string;
	    createdAt?: string;
	    conversationId?: string;
	    parentTaskId?: string;
	    workspaceId?: string;
	    workspacePath?: string;
	    events: BridgeEvent[];
	
	    static createFrom(source: any = {}) {
	        return new TaskHistoryEntry(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.taskId = source["taskId"];
	        this.createdAt = source["createdAt"];
	        this.conversationId = source["conversationId"];
	        this.parentTaskId = source["parentTaskId"];
	        this.workspaceId = source["workspaceId"];
	        this.workspacePath = source["workspacePath"];
	        this.events = this.convertValues(source["events"], BridgeEvent);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class UserSettings {
	    updateChannel?: string;
	    version: number;
	    defaults: GenerateDefaults;
	    workspaceDir?: string;
	    outputDir?: string;
	    bridgeBinaryPath?: string;
	    llmProvider?: LlmProvider;
	    onboardingCompletedAt?: string;
	    supportReportEndpoint?: string;
	    supportReportToken?: string;
	    proxy?: ProxySettings;
	    imageWatermark: ImageWatermarkSettings;
	    waiting2048Enabled: boolean;
	    usageAnalyticsEnabled: boolean;
	
	    static createFrom(source: any = {}) {
	        return new UserSettings(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.updateChannel = source["updateChannel"];
	        this.version = source["version"];
	        this.defaults = this.convertValues(source["defaults"], GenerateDefaults);
	        this.workspaceDir = source["workspaceDir"];
	        this.outputDir = source["outputDir"];
	        this.bridgeBinaryPath = source["bridgeBinaryPath"];
	        this.llmProvider = this.convertValues(source["llmProvider"], LlmProvider);
	        this.onboardingCompletedAt = source["onboardingCompletedAt"];
	        this.supportReportEndpoint = source["supportReportEndpoint"];
	        this.supportReportToken = source["supportReportToken"];
	        this.proxy = this.convertValues(source["proxy"], ProxySettings);
	        this.imageWatermark = this.convertValues(source["imageWatermark"], ImageWatermarkSettings);
	        this.waiting2048Enabled = source["waiting2048Enabled"];
	        this.usageAnalyticsEnabled = source["usageAnalyticsEnabled"];
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class WhoAmIResult {
	    mode: string;
	    userId?: string;
	    email?: string;
	    session?: string;
	    expiresAt?: string;
	
	    static createFrom(source: any = {}) {
	        return new WhoAmIResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.mode = source["mode"];
	        this.userId = source["userId"];
	        this.email = source["email"];
	        this.session = source["session"];
	        this.expiresAt = source["expiresAt"];
	    }
	}
	export class WorkspaceSummary {
	    id: string;
	    path: string;
	    name: string;
	    active: boolean;
	    updatedAt?: string;
	    lastActiveAt?: string;
	
	    static createFrom(source: any = {}) {
	        return new WorkspaceSummary(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.id = source["id"];
	        this.path = source["path"];
	        this.name = source["name"];
	        this.active = source["active"];
	        this.updatedAt = source["updatedAt"];
	        this.lastActiveAt = source["lastActiveAt"];
	    }
	}

}

export namespace xlsxeditor {
	
	export class ManagedSheet {
	    sheetName: string;
	    rows: string[][];
	
	    static createFrom(source: any = {}) {
	        return new ManagedSheet(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sheetName = source["sheetName"];
	        this.rows = source["rows"];
	    }
	}
	export class ModocImageAsset {
	    url: string;
	    dataUrl: string;
	
	    static createFrom(source: any = {}) {
	        return new ModocImageAsset(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.url = source["url"];
	        this.dataUrl = source["dataUrl"];
	    }
	}
	export class PrepareResult {
	    sessionId: string;
	    modocContent: string;
	    imageAssets?: ModocImageAsset[];
	
	    static createFrom(source: any = {}) {
	        return new PrepareResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.sessionId = source["sessionId"];
	        this.modocContent = source["modocContent"];
	        this.imageAssets = this.convertValues(source["imageAssets"], ModocImageAsset);
	    }
	
		convertValues(a: any, classs: any, asMap: boolean = false): any {
		    if (!a) {
		        return a;
		    }
		    if (a.slice && a.map) {
		        return (a as any[]).map(elem => this.convertValues(elem, classs));
		    } else if ("object" === typeof a) {
		        if (asMap) {
		            for (const key of Object.keys(a)) {
		                a[key] = new classs(a[key]);
		            }
		            return a;
		        }
		        return new classs(a);
		    }
		    return a;
		}
	}
	export class SaveResult {
	    filePath: string;
	
	    static createFrom(source: any = {}) {
	        return new SaveResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.filePath = source["filePath"];
	    }
	}
	export class StageImageResult {
	    url: string;
	
	    static createFrom(source: any = {}) {
	        return new StageImageResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.url = source["url"];
	    }
	}

}

