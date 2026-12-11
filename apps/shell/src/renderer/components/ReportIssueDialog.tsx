import { Button, Form, Modal, toast as message } from "@officedex/ui-shared/ui";
import { CopyOutlined } from "../ui/icons";
import { useEffect, useState } from "react";
import { usePort } from "../../shell/port/PortContext";
import type { SupportPort } from "@officedex/contracts/services";
import { useT } from "@officedex/ui-shared/i18n";
import { ImeInput, ImeTextArea } from "@officedex/ui-shared/ime";

interface ReportIssueDialogProps {
  open: boolean;
  taskId?: string;
  onClose: () => void;
}

interface FormValues {
  description: string;
  contactEmail?: string;
}

const SUPPORT_EMAIL = "support@officedex.ai";
const SUPPORT_EMAIL_URL = `mailto:${SUPPORT_EMAIL}`;

export function ReportIssueDialog({ open, taskId, onClose }: ReportIssueDialogProps) {
  const { support, system } = usePort();
  const [form] = Form.useForm<FormValues>();
  const t = useT();
  const [submitting, setSubmitting] = useState(false);
  const [submissionId, setSubmissionId] = useState("");
  const [context, setContext] = useState<Awaited<ReturnType<SupportPort["context"]>> | null>(null);

  useEffect(() => {
    setSubmissionId("");
    if (!open || !taskId) {
      setContext(null);
      return;
    }
    let cancelled = false;
    support.context(taskId).then((result) => {
      if (!cancelled) setContext(result);
    }).catch(() => {
      if (!cancelled) setContext(null);
    });
    return () => { cancelled = true; };
  }, [open, taskId, support]);

  async function handleCopyRequestId() {
    const requestId = submissionId || context?.requestId;
    if (!requestId) return;
    try {
      await navigator.clipboard.writeText(requestId);
      void message.success(t("report.toast.copiedRequestId"));
    } catch {
      void message.error(t("report.toast.copyFailed"));
    }
  }

  async function handleSubmit(values: FormValues) {
    setSubmitting(true);
    try {
      const result = await support.report({
        taskId,
        message: values.description,
        contactEmail: values.contactEmail || undefined,
      });
      if (!result.ok) {
        setSubmissionId(result.requestId ?? "");
        throw new Error(result.reason || t("report.toast.error"));
      }
      const requestId = result.requestId || context?.requestId || "";
      void message.success({
        content: (
          <span>
            {t("report.toast.submitted", { ticketId: result.ref ?? "" })}
            {requestId ? (
              <>
                {" "}
                <Button
                  type="link"
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={() => {
                    void navigator.clipboard.writeText(requestId);
                    void message.success(t("report.toast.copiedRequestId"));
                  }}
                >
                  {t("report.toast.copyRequestId")}
                </Button>
              </>
            ) : null}
          </span>
        ),
        duration: 6,
      });
      onClose();
      form.resetFields();
    } catch (error) {
      void message.error(
        error instanceof Error ? error.message : t("report.toast.error"),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title={t("report.dialog.title")}
      open={open}
      onCancel={submitting ? undefined : onClose}
      keyboard={!submitting}
      maskClosable={!submitting}
      footer={null}
      destroyOnHidden
    >
      {(submissionId || context?.requestId || context?.errorCode) ? (
        <div className="report-context-bar">
          {taskId ? <span className="report-context-item">{t("report.dialog.contextBar.task", { taskId })}</span> : null}
          {submissionId || context?.requestId ? <span className="report-context-item">{t("report.dialog.contextBar.request", { requestId: submissionId || context!.requestId })}</span> : null}
          {context?.errorCode ? <span className="report-context-item">{t("report.dialog.contextBar.error", { errorCode: context.errorCode })}</span> : null}
        </div>
      ) : null}

      {submissionId || context?.requestId ? (
        <Button
          icon={<CopyOutlined />}
          onClick={handleCopyRequestId}
          style={{ marginBottom: 16, borderRadius: 8 }}
        >
          {t("report.dialog.copyRequestId")}
        </Button>
      ) : null}

      <Form
        form={form}
        layout="vertical"
        initialValues={{ description: "", contactEmail: "" }}
        onFinish={handleSubmit}
      >
        <Form.Item
          name="description"
          label={t("report.dialog.description.label")}
          rules={[
            { required: true, message: t("report.dialog.description.required") },
            { min: 10, message: t("report.dialog.description.minLength") },
            { max: 500 },
          ]}
        >
          <ImeTextArea
            rows={4}
            placeholder={t("report.dialog.description.placeholder")}
            showCount
            maxLength={500}
          />
        </Form.Item>

        <Form.Item
          name="contactEmail"
          label={t("report.dialog.email.label")}
          rules={[
            { type: "email", message: t("report.dialog.email.invalid") },
          ]}
        >
          <ImeInput placeholder={t("report.dialog.email.placeholder")} />
        </Form.Item>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button disabled={submitting} onClick={onClose}>{t("report.dialog.cancel")}</Button>
          <Button
            type="primary"
            htmlType="submit"
            loading={submitting}
            style={{ borderRadius: 8 }}
          >
            {t("report.dialog.submit")}
          </Button>
        </div>
        <p style={{ margin: "12px 0 0", fontSize: 12, opacity: 0.78 }}>
          {t("report.dialog.supportHint")}{" "}
          <a
            href={SUPPORT_EMAIL_URL}
            onClick={(event) => {
              if (!system?.openExternal) return;
              event.preventDefault();
              void system.openExternal(SUPPORT_EMAIL_URL).catch(() => undefined);
            }}
          >
            {SUPPORT_EMAIL}
          </a>
        </p>
      </Form>
    </Modal>
  );
}
