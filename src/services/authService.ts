import { Request, Response } from "express";
import mongoose from "mongoose";
import { AdminModel } from "../database/models/admin";
import { ProjectManagerModel } from "../database/models/projectManager";
import { OperatorModel } from "../database/models/operator";
import { AssociateModel as AgentModel } from "../database/models/associate";
import { AssociateCompanyModel } from "../database/models/associateCompany";
import { InventoryManagerModel } from "../database/models/inventoryManager";
import { CustomerSupportAgentModel } from "../database/models/customerSupportAgent";
import { DesignationModel } from "../database/models/designation";
import { CompanyInterestProfileModel } from "../database/models/companyInterestProfile";
import { CompanyCapabilityChangeRequestModel } from "../database/models/companyCapabilityChangeRequest";
import { StateModel } from "../database/models/state";
import { DistrictModel } from "../database/models/district";
import { DivisionModel } from "../database/models/division";
import { PincodeEntryModel } from "../database/models/pincodeEntry";
import { CountryModel } from "../database/models/country";
import { CompanyFunctionModel } from "../database/models/companyFunction";
import { CompanySubFunctionModel } from "../database/models/companySubFunction";
import { JobRoleModel } from "../database/models/jobRole";
import { JobTypeModel } from "../database/models/jobType";
import { LanguageModel } from "../database/models/language";
import { CompanyFunctionMappingModel } from "../database/models/companyFunctionMapping";
import { comparePasswords } from "../utils/passwordUtils";
import { createAuthSession } from "../utils/authSession";
import { AuthSessionModel } from "../database/models/authSession";
import { generateEmailVerificationToken, generateJWTToken } from "../utils/tokenUtils";
import verificationService from "./verification.service";
import logger from "../utils/apiLogger";
import { normalizePhoneInput } from "../utils/phone";
import { AssociateReferralService } from "./associateReferral.service";
import { AssociateReferralShareService } from "./associateReferralShare.service";
import {
    ASSOCIATE_PASSWORD_ERROR,
    REPEATED_PHONE_ERROR,
    isRepeatedDigitPhone,
    isStrongAssociatePassword,
} from "../utils/associateRegistrationValidation";
import { getAuthCookieOptions } from "../utils/cookieOptions";
import { PERSISTENT_SESSION_DURATION_MS, TRANSIENT_SESSION_DURATION_MS } from "../utils/authSessionPolicy";
import { SELECTABLE_COMPANY_FUNCTION_SLUGS, COMPANY_FUNCTION_TAXONOMY_VERSION, normalizeSelectableCompanyFunctionSlugs, normalizeCompanyFunctionSlugs } from "../utils/companyCapabilities";
import {
    COMPANY_INTERESTS,
    normalizeAssociateInterests,
    normalizeCompanyInterests,
} from "../constants/companyInterests";
import { notificationService } from "./notificationService";
import { NotificationEntityTypes, NotificationTypes } from "../constants/notificationTypes";
import { verifyGoogleIdToken } from "../utils/googleAuth";
import { verifyAppleIdentityToken } from "../utils/appleAuth";
import { VerificationModel } from "../database/models/verification";
import { featureFlags } from "../config/featureFlags";
import {
    PRE_AUTH_BLOCKED_MESSAGE,
    toBlockedResponsePayload,
} from "../utils/preAuthGuard";
import { CIN_REGEX, GST_REGEX, IEC_REGEX, hasValidGstinChecksum, normalizeCompanyIdentifier } from "../utils/companyIdentifiers";
import { verifyGstinProof } from "./gstinLookupService";
import { sendCompanyRegistrationNoticeEmail } from "../utils/mailer";
import { CompanyMembershipRequestModel } from "../database/models/companyMembershipRequest";
import { CompanyGovernanceAuditModel } from "../database/models/companyGovernanceAudit";
import { notifyCompanyMembershipApprovers } from "./companyMembershipNotificationService";

const resolveGstVerification = async (company: any, gstin: string) => {
    if (!gstin) return { gstVerificationStatus: "UNVERIFIED" };
    const proofToken = String(company?.gstVerificationProof || "").trim();
    if (!proofToken) return { gstVerificationStatus: "UNVERIFIED" };
    const verified = verifyGstinProof(proofToken, gstin);
    if (!verified || !["ACTIVE", "ACT", "VALID"].includes(String(verified.registrationStatus).toUpperCase())) {
        throw Object.assign(new Error("GST verification has expired or is invalid. Please verify the GSTIN again."), { status: 400 });
    }
    const duplicate = await AssociateCompanyModel.findOne({ gstin, gstVerificationStatus: "VERIFIED" }).select("_id").lean();
    if (duplicate) throw Object.assign(new Error("This verified GSTIN is already linked to another company."), { status: 409 });
    return {
        name: verified.legalName,
        address: verified.registeredAddress,
        gstVerificationStatus: "VERIFIED",
        registeredTradeName: verified.tradeName,
        registeredAddress: verified.registeredAddress,
        gstStateCode: verified.stateCode,
        gstVerification: {
            provider: verified.provider, providerReference: verified.providerReference,
            verifiedAt: new Date(verified.lookedUpAt), registrationStatus: verified.registrationStatus,
            registrationDate: verified.registrationDate, cancellationDate: verified.cancellationDate,
            legalName: verified.legalName, tradeName: verified.tradeName, registeredAddress: verified.registeredAddress,
            stateCode: verified.stateCode, constitution: verified.constitution, taxpayerType: verified.taxpayerType,
            centreJurisdiction: verified.centreJurisdiction, stateJurisdiction: verified.stateJurisdiction,
            businessActivities: verified.businessActivities,
        },
    };
};

const generateRandomPassword = (length = 12) => {
    const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const lower = "abcdefghijklmnopqrstuvwxyz";
    const numbers = "0123456789";
    const all = `${upper}${lower}${numbers}`;
    let password = `${upper[Math.floor(Math.random() * upper.length)]}${numbers[Math.floor(Math.random() * numbers.length)]}`;
    while (password.length < length) {
        password += all[Math.floor(Math.random() * all.length)];
    }
    return password;
};

const COUNTRY_ALIAS_TO_CODE: Record<string, string> = {
    UAE: "AE",
    USA: "US",
    UK: "GB",
    KSA: "SA",
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normalizeCountryToken = (value: string) => String(value || "").trim().toUpperCase().replace(/[^A-Z]/g, "");

const DRAFT_PHONE_E164 = "+910000000000";
const DRAFT_PHONE_COUNTRY = "+91";
const DRAFT_PHONE_NATIONAL = "0000000000";
const DRAFT_OPERATOR_ADDRESS = "Pending";
const BLOCKED_ACCOUNT_MESSAGE = PRE_AUTH_BLOCKED_MESSAGE;
const PENDING_APPROVAL_MESSAGE = "Account pending admin approval.";
const LOGIN_COOLDOWN_CODE = "LOGIN_COOLDOWN";
const DUMMY_PASSWORD_HASH = "$2a$10$.nynYacPM08xksf4TXFan.ADG7I8tebcTIMy1VUWNsmsuyhWJGV9S";
export const LOGIN_COOLDOWN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_DURATIONS_MS = [
    5 * 60 * 1000,
    15 * 60 * 1000,
    60 * 60 * 1000,
    24 * 60 * 60 * 1000,
];

const deriveDisplayName = (email: string) => {
    const local = String(email || "").split("@")[0] || "New User";
    const cleaned = local.replace(/[._-]+/g, " ").trim();
    return cleaned ? cleaned.replace(/\b\w/g, (c) => c.toUpperCase()) : "New User";
};

const sendRejectedAccountResponse = (res: Response, userDoc?: any) => {
    return res.status(403).json({
        success: false,
        status: "rejected",
        isRejected: true,
        message: BLOCKED_ACCOUNT_MESSAGE,
    });
};

const isCooldownRole = (role: any) => {
    const normalized = String(role || "").toLowerCase();
    return [
        "admin",
        "projectmanager",
        "project_manager",
        "operator",
        "team",
        "warehouse_operator",
        "warehouse-operator",
        "warehouseoperator",
        "associate",
        "activitymanager",
        "inventorymanager",
        "customersupport",
        "customer_support",
        "customer-support",
        "worker",
    ].includes(normalized);
};

const getLoginCooldownPayload = (userDoc: any, now = new Date()) => {
    const lockedUntilValue = userDoc?.loginLockedUntil ? new Date(userDoc.loginLockedUntil) : null;
    if (!lockedUntilValue || Number.isNaN(lockedUntilValue.getTime()) || lockedUntilValue.getTime() <= now.getTime()) {
        return null;
    }
    return {
        success: false,
        code: LOGIN_COOLDOWN_CODE,
        message: "Too many incorrect password attempts. Please wait before trying again.",
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntilValue.getTime() - now.getTime()) / 1000)),
        lockedUntil: lockedUntilValue.toISOString(),
        failedAttempts: Number(userDoc?.failedLoginAttempts || 0),
        maxAttempts: LOGIN_COOLDOWN_MAX_ATTEMPTS,
        lockoutLevel: Number(userDoc?.loginLockoutLevel || 0),
    };
};

const sendLoginCooldownResponse = (res: Response, userDoc: any) => {
    const lockedUntil = userDoc?.loginLockedUntil ? new Date(userDoc.loginLockedUntil) : new Date(Date.now() + LOGIN_LOCKOUT_DURATIONS_MS[0]);
    const payload = getLoginCooldownPayload(userDoc) || {
        success: false,
        code: LOGIN_COOLDOWN_CODE,
        message: "Too many incorrect password attempts. Please wait before trying again.",
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil.getTime() - Date.now()) / 1000)),
        lockedUntil: lockedUntil.toISOString(),
        failedAttempts: Number(userDoc?.failedLoginAttempts || LOGIN_COOLDOWN_MAX_ATTEMPTS),
        maxAttempts: LOGIN_COOLDOWN_MAX_ATTEMPTS,
        lockoutLevel: Number(userDoc?.loginLockoutLevel || 1),
    };
    res.setHeader("Retry-After", String(payload.retryAfterSeconds));
    return res.status(429).json(payload);
};

const recordFailedPasswordAttempt = async (userDoc: any) => {
    const nextAttempts = Number(userDoc?.failedLoginAttempts || 0) + 1;
    userDoc.failedLoginAttempts = nextAttempts;
    userDoc.lastFailedLoginAt = new Date();
    if (nextAttempts >= LOGIN_COOLDOWN_MAX_ATTEMPTS) {
        const nextLevel = Math.max(1, Number(userDoc?.loginLockoutLevel || 0) + 1);
        const duration = LOGIN_LOCKOUT_DURATIONS_MS[Math.min(nextLevel - 1, LOGIN_LOCKOUT_DURATIONS_MS.length - 1)];
        userDoc.loginLockoutLevel = nextLevel;
        userDoc.loginLockedUntil = new Date(Date.now() + duration);
    }
    await userDoc.save();
    return nextAttempts >= LOGIN_COOLDOWN_MAX_ATTEMPTS;
};

const resetLoginCooldown = async (userDoc: any) => {
    if (!userDoc) return;
    const hasFailedAttempts = Number(userDoc.failedLoginAttempts || 0) > 0;
    const hasLock = Boolean(userDoc.loginLockedUntil || userDoc.lastFailedLoginAt);
    if (!hasFailedAttempts && !hasLock) return;
    userDoc.failedLoginAttempts = 0;
    userDoc.loginLockedUntil = null;
    userDoc.lastFailedLoginAt = null;
    userDoc.loginLockoutLevel = 0;
    await userDoc.save();
};

export const getAuthNextPath = (user: any, role: string) => {
    const normalizedRole = normalizeAuthRole(role);
    const registrationStatus = String(user?.registrationStatus || "APPROVED").toUpperCase();
    if ((normalizedRole === "Associate" || normalizedRole === "Operator") && user?.onboardingComplete === false) {
        return "/dashboard/onboarding";
    }
    if ((normalizedRole === "Associate" || normalizedRole === "Operator") && registrationStatus !== "APPROVED") {
        return "/dashboard/pending-approval";
    }
    return "/dashboard";
};

export const normalizeAuthRole = (role: any) => {
    const normalized = String(role || "").trim().toLowerCase();
    if (normalized === "admin") return "Admin";
    if (normalized === "projectmanager" || normalized === "project_manager" || normalized === "project-manager") return "ProjectManager";
    if (normalized === "activitymanager" || normalized === "inventorymanager" || normalized === "inventory_manager") return "InventoryManager";
    if (normalized === "customersupport" || normalized === "customer_support" || normalized === "customer-support") return "CustomerSupport";
    if (normalized === "operator" || normalized === "team" || normalized === "warehouse_operator" || normalized === "warehouse-operator" || normalized === "warehouseoperator" || normalized === "worker") return "Operator";
    if (normalized === "associate") return "Associate";
    return "";
};

export const getAuthModelForRole = (role: any) => {
    const canonicalRole = normalizeAuthRole(role);
    const models: Record<string, any> = {
        Admin: AdminModel,
        ProjectManager: ProjectManagerModel,
        InventoryManager: InventoryManagerModel,
        CustomerSupport: CustomerSupportAgentModel,
        Operator: OperatorModel,
        Associate: AgentModel,
    };
    return { canonicalRole, model: models[canonicalRole] || null };
};

const isDuplicateKeyError = (error: any) => Number(error?.code) === 11000;
const isValidationError = (error: any) => String(error?.name || "") === "ValidationError" || String(error?.name || "") === "CastError";

const sendNormalizedAuthError = (
    res: Response,
    error: any,
    fallbackMessage = "Request failed. Please check the details and try again."
) => {
    const explicitStatus = Number(error?.status || 0);
    if (explicitStatus >= 400 && explicitStatus < 500) {
        return res.status(explicitStatus).json({ success: false, message: error?.message || fallbackMessage });
    }
    if (isDuplicateKeyError(error)) {
        return res.status(400).json({
            success: false,
            message: "Registration failed. This email or company is already registered.",
        });
    }
    if (isValidationError(error)) {
        return res.status(400).json({
            success: false,
            message: error?.message || fallbackMessage,
        });
    }
    return res.status(500).json({
        success: false,
        message: error?.message || fallbackMessage,
    });
};

const hasVerifiedOnboardingEmail = async (userDoc: any, role: "Associate" | "Operator", requestedEmail: any) => {
    const currentEmail = String(userDoc?.email || "").trim().toLowerCase();
    const nextEmail = String(requestedEmail || "").trim().toLowerCase();
    if (!currentEmail || !nextEmail || currentEmail !== nextEmail) {
        return {
            ok: false,
            message: "Verified email cannot be changed during onboarding. Please restart verification for the new email.",
        };
    }

    const authProvider = String(userDoc?.authProvider || "LOCAL").toUpperCase();
    if (authProvider === "GOOGLE" && (userDoc?.googleEmailVerified === true || userDoc?.isEmailVerified === true)) {
        return { ok: true };
    }

    if (userDoc?.isEmailVerified !== true) {
        return { ok: false, message: "Please verify your email OTP before completing onboarding." };
    }

    const verifiedRecord = await VerificationModel.findOne({
        userId: String(userDoc._id),
        userType: role,
        method: "email",
        verified: true,
    }).sort({ createdAt: -1, _id: -1 }).lean();

    if (!verifiedRecord) {
        return { ok: false, message: "Please verify your email OTP before completing onboarding." };
    }

    return { ok: true };
};

const hasVerifiedOnboardingPhone = (userDoc: any, requestedPhone: any, requestedCountryCode?: any, requestedNational?: any) => {
    const current = normalizePhoneInput({ rawPhone: userDoc?.phone, rawCountryCode: userDoc?.phoneCountryCode, rawNational: userDoc?.phoneNational });
    const requested = normalizePhoneInput({ rawPhone: requestedPhone, rawCountryCode: requestedCountryCode, rawNational: requestedNational });
    if (!current.e164 || current.e164 !== requested.e164) return { ok: false, message: "Verified WhatsApp number cannot be changed during onboarding. Update and re-verify the number first." };
    if (userDoc?.isPhoneVerified !== true) return { ok: false, message: "Please verify your WhatsApp OTP before completing onboarding." };
    return { ok: true };
};

export const issueAuthCookie = async (res: Response, userForToken: any, rememberMe = false) => {
    const jwtExpiresIn = rememberMe ? "30d" : "2h";
    const cookieMaxAge = rememberMe ? PERSISTENT_SESSION_DURATION_MS : TRANSIENT_SESSION_DURATION_MS;
    const expiresAt = new Date(Date.now() + cookieMaxAge);
    const sessionId = await createAuthSession(res.req, userForToken, userForToken.role, expiresAt, rememberMe);
    const token = generateJWTToken(userForToken, jwtExpiresIn, sessionId, rememberMe);
    const host = String(res.req?.headers["x-forwarded-host"] || res.req?.headers.host || "");
    const cookieOptions = getAuthCookieOptions(host, cookieMaxAge);
    res.setHeader("Cache-Control", "no-store");
    res.cookie("auth_token", token, cookieOptions);
};

const issueEmailVerificationCookie = (res: Response, userForToken: any) => {
    const maxAge = 15 * 60 * 1000;
    const token = generateEmailVerificationToken(userForToken, "15m");
    const host = String(res.req?.headers["x-forwarded-host"] || res.req?.headers.host || "");
    res.setHeader("Cache-Control", "no-store");
    res.cookie("auth_token", token, getAuthCookieOptions(host, maxAge));
};
const countryAcronym = (name: string) =>
    String(name || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => part[0]?.toUpperCase() || "")
        .join("");

const resolveCountry = async (countryInput: any) => {
    const raw = String(countryInput || "").trim();
    if (!raw) return null;

    if (mongoose.Types.ObjectId.isValid(raw)) {
        const byId = await CountryModel.findById(raw).select("_id name code").lean();
        if (byId) return byId;
    }

    const token = normalizeCountryToken(raw);
    const mappedCode = COUNTRY_ALIAS_TO_CODE[token] || token;

    let found = await CountryModel.findOne({
        $or: [
            { code: mappedCode },
            { name: new RegExp(`^${escapeRegex(raw)}$`, "i") },
        ],
    })
        .select("_id name code")
        .lean();
    if (found) return found;

    const words = raw.split(/\s+/).map((w) => w.trim()).filter(Boolean);
    if (words.length > 0) {
        found = await CountryModel.findOne({
            $and: words.map((word) => ({ name: new RegExp(escapeRegex(word), "i") })),
        })
            .select("_id name code")
            .lean();
        if (found) return found;
    }

    if (token.length >= 2 && token.length <= 4) {
        const countries = await CountryModel.find({ isDeleted: { $ne: true } }).select("_id name code").lean();
        const byAcronym = countries.find((row: any) => countryAcronym(String(row?.name || "")) === token);
        if (byAcronym) return byAcronym;
    }

    return null;
};

const syncCompanyInterests = async (params: {
    associateCompanyId: any;
    interests: string[];
    updatedBy?: any;
    updatedByRole?: string;
}) => {
    const associateCompanyId = params.associateCompanyId;
    const interests = normalizeCompanyInterests(params.interests);
    await CompanyInterestProfileModel.findOneAndUpdate(
        { associateCompanyId },
        {
            $set: {
                interests,
                isConfigured: interests.length > 0,
                updatedBy: params.updatedBy || null,
                updatedByRole: params.updatedByRole || null,
            },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await AssociateCompanyModel.findByIdAndUpdate(associateCompanyId, {
        $set: { soughtCapabilities: normalizeCompanyFunctionSlugs(interests, "sought") },
    });
    return interests;
};

const syncCompanyFunctionMappings = async (params: {
    companyId: any;
    selectedSubFunctionIds: any[];
}) => {
    const companyId = params.companyId;
    const subFunctionIds = Array.from(
        new Set((params.selectedSubFunctionIds || []).map((id) => String(id || "").trim()).filter(Boolean))
    );
    if (!subFunctionIds.length) {
        throw new Error("At least one company sub-function is required.");
    }

    const subFunctions = await CompanySubFunctionModel.find({
        _id: { $in: subFunctionIds },
        isActive: true,
    })
        .select("_id functionId")
        .lean();

    if (subFunctions.length !== subFunctionIds.length) {
        throw new Error("One or more selected company sub-functions are invalid or inactive.");
    }

    const functionIds = Array.from(new Set(subFunctions.map((sub: any) => String(sub.functionId))));
    const functionRows = await CompanyFunctionModel.find({
        _id: { $in: functionIds },
        isActive: true,
        slug: { $in: SELECTABLE_COMPANY_FUNCTION_SLUGS },
    }).select("slug").lean();
    if (functionRows.length !== functionIds.length) {
        throw new Error("One or more selected company categories are unavailable.");
    }

    await CompanyFunctionMappingModel.deleteMany({ companyId });
    await CompanyFunctionMappingModel.insertMany(
        subFunctions.map((sub: any) => ({
            companyId,
            functionId: sub.functionId,
            subFunctionId: sub._id,
            isVerified: false,
        }))
    );

    const capabilitySlugs = Array.from(
        new Set(functionRows.map((row: any) => String(row.slug || "").toUpperCase()).filter(Boolean))
    );

    await AssociateCompanyModel.findByIdAndUpdate(companyId, {
        $set: { providedCapabilities: capabilitySlugs },
    });
};

const syncCompanyFunctions = async (params: {
    companyId: any;
    selectedFunctionIds: any[];
    selectedFunctionPriorities?: any[];
    kind?: "provided" | "sought";
}) => {
    const companyId = params.companyId;
    const rawFunctionIds = (params.selectedFunctionIds || []).map((id) => String(id || "").trim()).filter(Boolean);
    if (new Set(rawFunctionIds).size !== rawFunctionIds.length) {
        throw new Error("Company categories must be unique.");
    }
    const functionIds = rawFunctionIds.filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (!functionIds.length) {
        throw new Error("At least one company category is required.");
    }
    if (functionIds.length > 6) {
        throw new Error("You can select up to 6 company categories in each section.");
    }

    const rawPriorityIds = (params.selectedFunctionPriorities || []).map((id) => String(id || "").trim()).filter(Boolean);
    if (new Set(rawPriorityIds).size !== rawPriorityIds.length) {
        throw new Error("Company category priorities must be unique.");
    }
    if (rawPriorityIds.length > 3) {
        throw new Error("You can choose up to 3 priorities in each section.");
    }
    const priorityIds = rawPriorityIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (priorityIds.length !== rawPriorityIds.length || priorityIds.some((id) => !functionIds.includes(id))) {
        throw new Error("Every priority must belong to its corresponding company-category selection.");
    }

    const functions = await CompanyFunctionModel.find({
        _id: { $in: functionIds },
        isActive: true,
        slug: { $in: SELECTABLE_COMPANY_FUNCTION_SLUGS },
    })
        .select("_id slug availableIn")
        .lean();

    if (functions.length !== functionIds.length) {
        throw new Error("One or more selected company categories are invalid or inactive.");
    }

    const kind = params.kind || "provided";
    if (functions.some((row: any) => !((row.availableIn || ["provided", "sought"]).includes(kind)))) {
        throw new Error(`One or more selected company categories are not available under ${kind}.`);
    }

    if ((params.kind || "provided") === "provided") {
        await CompanyFunctionMappingModel.deleteMany({ companyId });
    }

    const capabilitySlugs = normalizeCompanyFunctionSlugs(functions.map((row: any) => row.slug), kind);

    const isSought = params.kind === "sought";
    await AssociateCompanyModel.findByIdAndUpdate(companyId, {
        $set: isSought
            ? { soughtCapabilities: capabilitySlugs, soughtCapabilityPriorities: priorityIds }
            : { providedCapabilities: capabilitySlugs, providedCapabilityPriorities: priorityIds },
    });
};

export const authenticateUser = async (req: Request, res: Response) => {
    // ... (existing code, unchanged)
    try {
        const { email, password, role } = req.body;

        if (!email || !password) {
            return res.status(400).json({ message: "Email and password are required" });
        }

        let user: any = null;
        let finalRole = normalizeAuthRole(role);
        const { canonicalRole, model } = getAuthModelForRole(role);

        if (role && model) {
            user = await model.findOne({ email });
            finalRole = canonicalRole;
        } else {
            user = await AdminModel.findOne({ email });
            if (user) finalRole = "Admin";
        }

        if (!user) {
            return res.status(401).json({ message: "Invalid credentials" });
        }

        if (user.isDeleted) {
            return res.status(401).json({ message: "Account has been deleted" });
        }

        const roleLower = String(finalRole || "").toLowerCase();
        if (roleLower === "associate") {
            const registrationStatus = String((user as any).registrationStatus || "PENDING_REVIEW").toUpperCase();
            if (registrationStatus === "REJECTED") {
                return sendRejectedAccountResponse(res, user);
            }
            if (registrationStatus === "APPROVED" && user.isActive === false) {
                return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
            }
        } else if (roleLower === "operator" || roleLower === "team" || roleLower === "warehouse_operator" || roleLower === "warehouse-operator" || roleLower === "warehouseoperator") {
            const registrationStatus = String((user as any).registrationStatus || "APPROVED").toUpperCase();
            if (registrationStatus === "REJECTED") {
                return sendRejectedAccountResponse(res, user);
            }
            if (registrationStatus === "APPROVED" && user.isActive === false) {
                return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
            }
        } else if (user.isActive === false) {
            return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
        }

        if (isCooldownRole(roleLower)) {
            const cooldownPayload = getLoginCooldownPayload(user);
            if (cooldownPayload) {
                res.setHeader("Retry-After", String(cooldownPayload.retryAfterSeconds));
                return res.status(429).json(cooldownPayload);
            }
        }

        const isMatch = await user.comparePassword(password);
        if (!isMatch) {
            if (isCooldownRole(roleLower)) {
                const isLocked = await recordFailedPasswordAttempt(user);
                if (isLocked) {
                    return sendLoginCooldownResponse(res, user);
                }
            }
            return res.status(401).json({ message: "Invalid credentials" });
        }

        if (isCooldownRole(roleLower)) {
            await resetLoginCooldown(user);
        }

        const rememberMe = Boolean(req.body.rememberMe);
        const jwtExpiresIn = rememberMe ? "24h" : "2h";
        const cookieMaxAge = rememberMe ? 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000;

        const normalizedRole = normalizeAuthRole(finalRole) || finalRole;
        const userForToken = {
            ...user.toObject(),
            role: normalizedRole,
            // Ensure associateCompany is included if present (for AssociateCompany scope)
            associateCompany: user.associateCompany
        };
        await user.updateOne({ $set: { lastLoginAt: new Date() } });
        await issueAuthCookie(res, userForToken, rememberMe);
        const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
        const cookieOptions = getAuthCookieOptions(host, cookieMaxAge);
        logger.info("Auth cookie set", {
            route: "login",
            origin: String(req.headers.origin || ""),
            host,
            userAgent: String(req.headers["user-agent"] || "").slice(0, 160),
            sameSite: cookieOptions.sameSite,
            secure: cookieOptions.secure,
            hasDomain: Boolean(cookieOptions.domain),
        });

        res.json({
            success: true,
            user: {
                id: user._id,
                email: user.email,
                name: user.name,
                role: normalizedRole,
                registrationStatus: (user as any).registrationStatus || null,
            }
        });

    } catch (error: any) {
        res.status(500).json({ success: false, message: "Login failed. Please try again." });
    }
};

export const authenticateUnifiedUser = async (req: Request, res: Response) => {
    try {
        const identifier = String(req.body?.identifier || req.body?.email || "").trim().toLowerCase();
        const password = String(req.body?.password || "");
        if (!identifier || !password) {
            return res.status(400).json({ success: false, code: "INVALID_CREDENTIALS", message: "Email or mobile number and password are required." });
        }

        const identifierFilter = identifier.includes("@")
            ? { email: identifier }
            : { phone: normalizePhoneInput({ rawPhone: identifier }).e164 };

        const [operator, associate] = await Promise.all([
            OperatorModel.findOne(identifierFilter),
            AgentModel.findOne(identifierFilter),
        ]);
        const user: any = operator || associate;
        const role = operator ? "Operator" : associate ? "Associate" : "";
        const isMatch = user && !user.isDeleted
            ? await user.comparePassword(password)
            : await comparePasswords(password, DUMMY_PASSWORD_HASH);
        if (!user || user.isDeleted || !isMatch) {
            if (user && !user.isDeleted && !getLoginCooldownPayload(user)) {
                await recordFailedPasswordAttempt(user);
            }
            return res.status(401).json({ success: false, code: "INVALID_CREDENTIALS", message: "Invalid email or password." });
        }

        const registrationStatus = String(user.registrationStatus || "APPROVED").toUpperCase();
        if (registrationStatus === "REJECTED") {
            return res.status(403).json({ success: false, code: "ACCOUNT_BLOCKED", message: BLOCKED_ACCOUNT_MESSAGE });
        }
        if (registrationStatus === "APPROVED" && user.isActive === false) {
            return res.status(403).json({ success: false, code: "ACCOUNT_BLOCKED", message: "Account access is disabled. Please contact support." });
        }

        const cooldownPayload = getLoginCooldownPayload(user);
        if (cooldownPayload) {
            res.setHeader("Retry-After", String(cooldownPayload.retryAfterSeconds));
            return res.status(429).json({ ...cooldownPayload, code: "RATE_LIMITED" });
        }

        await resetLoginCooldown(user);
        await user.updateOne({ $set: { lastLoginAt: new Date() } });
        await issueAuthCookie(res, { ...user.toObject(), role }, Boolean(req.body?.rememberMe));
        return res.json({
            success: true,
            next: getAuthNextPath(user, role),
            user: { id: user._id, email: user.email, name: user.name, role, registrationStatus },
        });
    } catch (error: any) {
        logger.warn("Unified password login failed", { error: error?.message || error });
        return res.status(500).json({ success: false, code: "AUTH_UNAVAILABLE", message: "Sign-in is temporarily unavailable." });
    }
};

export const requestPasswordReset = async (req: Request, res: Response) => {
    try {
        const { email, role } = req.body;
        logger.info(`🔑 Password reset requested for: ${email} with role: ${role}`);
        if (!email || !role) return res.status(400).json({ message: "Email and role are required" });

        const models: Record<string, any> = {
            "Admin": AdminModel,
            "admin": AdminModel,
            "ProjectManager": ProjectManagerModel,
            "projectmanager": ProjectManagerModel,
            "Operator": OperatorModel,
            "operator": OperatorModel,
            "Associate": AgentModel,
            "associate": AgentModel,
            "ActivityManager": InventoryManagerModel,
            "activitymanager": InventoryManagerModel,
            "CustomerSupport": CustomerSupportAgentModel,
            "customersupport": CustomerSupportAgentModel
        };

        const model = models[role];
        if (!model) return res.status(400).json({ message: "Invalid role" });

        const user = await model.findOne({ email });
        if (!user) {
            logger.warn(`❌ Password reset failed: User NOT found for email: ${email}`);
            return res.status(404).json({ message: "User not found" });
        }

        const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown";
        const userAgent = req.headers["user-agent"] || "unknown";

        await verificationService.initiateVerification(
            user._id.toString(),
            role,
            "email",
            ip.toString(),
            userAgent,
            email,
            req.language,
            { authEmailType: "forgot_password_otp" }
        );

        res.json({ success: true, message: "OTP sent to your email" });
    } catch (error: any) {
        res.status(500).json({ success: false, message: error?.message || "Unable to send password reset OTP." });
    }
};

export const completePasswordReset = async (req: Request, res: Response) => {
    try {
        const { email, role, code, newPassword } = req.body;
        if (!email || !role || !code || !newPassword) {
            return res.status(400).json({ message: "All fields are required" });
        }

        const models: Record<string, any> = {
            "Admin": AdminModel,
            "admin": AdminModel,
            "ProjectManager": ProjectManagerModel,
            "projectmanager": ProjectManagerModel,
            "Operator": OperatorModel,
            "operator": OperatorModel,
            "Associate": AgentModel,
            "associate": AgentModel,
            "ActivityManager": InventoryManagerModel,
            "activitymanager": InventoryManagerModel,
            "CustomerSupport": CustomerSupportAgentModel,
            "customersupport": CustomerSupportAgentModel
        };

        const model = models[role];
        if (!model) return res.status(400).json({ message: "Invalid role" });

        const user = await model.findOne({ email });
        if (!user) return res.status(404).json({ message: "User not found" });

        await verificationService.verify(user._id.toString(), role, code, "email");

        user.password = newPassword;
        await user.save();
        await resetLoginCooldown(user);

        res.json({ success: true, message: "Password reset successful" });
    } catch (error: any) {
        res.status(400).json({ success: false, message: error?.message || "Password reset failed. Please retry." });
    }
};

export const logoutUser = async (req: Request, res: Response) => {
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
    const cookieOptions = getAuthCookieOptions(host);
    const { maxAge: _maxAge, ...clearCookieOptions } = cookieOptions;
    res.setHeader("Cache-Control", "no-store");
    res.clearCookie("auth_token", clearCookieOptions);
    if (req.user?.sessionId) {
        await AuthSessionModel.updateOne({ sessionId: req.user.sessionId, userId: req.user.id }, { $set: { revokedAt: new Date() } });
    }
    res.json({ success: true, message: "Logged out successfully" });
};

export const getEmailStatus = async (req: Request, res: Response) => {
    try {
        const email = String(req.query?.email || "").trim().toLowerCase();
        if (!email) {
            return res.status(400).json({ success: false, message: "Email is required" });
        }
        res.setHeader("Cache-Control", "no-store");
        return res.json({ success: true, canContinue: true });
    } catch (error: any) {
        return res.status(500).json({ success: false, message: error?.message || "Unable to verify email." });
    }
};

export const identifyAuthEmail = async (req: Request, res: Response) => {
    try {
        const email = String(req.body?.email || "").trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, code: "INVALID_EMAIL", message: "Enter a valid email address." });
        }

        const [admin, projectManager, inventoryManager, supportAgent, operator, associate] = await Promise.all([
            AdminModel.findOne({ email }).select("_id").lean(),
            ProjectManagerModel.findOne({ email }).select("_id").lean(),
            InventoryManagerModel.findOne({ email }).select("_id").lean(),
            CustomerSupportAgentModel.findOne({ email }).select("_id").lean(),
            OperatorModel.findOne({ email, isDeleted: { $ne: true } }).select("_id onboardingComplete").lean(),
            AgentModel.findOne({ email, isDeleted: { $ne: true } }).select("_id onboardingComplete").lean(),
        ]);

        const publicAccount: any = operator || associate;
        const staffAccount = admin || projectManager || inventoryManager || supportAgent;
        const next = publicAccount
            ? (publicAccount.onboardingComplete === true ? "SIGN_IN" : "RESUME_ONBOARDING")
            : staffAccount
                ? "SIGN_IN"
                : "SELECT_ROLE";

        res.setHeader("Cache-Control", "no-store");
        return res.json({ success: true, next });
    } catch (error: any) {
        logger.warn("Email-first auth identification failed", { error: error?.message || error });
        return res.status(500).json({ success: false, code: "AUTH_UNAVAILABLE", message: "Sign-in is temporarily unavailable." });
    }
};

export const authenticateGoogle = async (req: Request, res: Response) => {
    try {
        const idToken = String(req.body?.idToken || "").trim();
        let role = String(req.body?.role || "").trim();
        const intent = String(req.body?.intent || "login").trim().toLowerCase();
        const rememberMe = Boolean(req.body?.rememberMe);

        if (!idToken) {
            return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Google credential is required." });
        }
        if (intent === "register" && role !== "Associate" && role !== "Operator") {
            return res.status(400).json({ success: false, message: "Google login is only enabled for Associate and Operator." });
        }

        const googlePayload = await verifyGoogleIdToken(idToken);
        const email = String(googlePayload.email || "").trim().toLowerCase();
        if (!email) {
            return res.status(400).json({ success: false, message: "Google email is required." });
        }

        const [admin, projectManager, inventoryManager, supportAgent, operatorExisting, associateExisting] = await Promise.all([
            AdminModel.findOne({ email }).select("_id").lean(),
            ProjectManagerModel.findOne({ email }).select("_id").lean(),
            InventoryManagerModel.findOne({ email }).select("_id").lean(),
            CustomerSupportAgentModel.findOne({ email }).select("_id").lean(),
            OperatorModel.findOne({ email }).select("_id registrationStatus reviewNotes isActive").lean(),
            AgentModel.findOne({ email }).select("_id registrationStatus reviewNotes isActive").lean(),
        ]);
        const existingRole =
            admin ? "Admin" :
                projectManager ? "ProjectManager" :
                    inventoryManager ? "InventoryManager" :
                        supportAgent ? "CustomerSupport" :
                        operatorExisting ? "Operator" :
                            associateExisting ? "Associate" : null;

        if (intent === "login" && (existingRole === "Associate" || existingRole === "Operator")) {
            role = existingRole;
        }

        if (existingRole && role && existingRole !== role) {
            return res.status(409).json({
                success: false,
                message: "Account exists under a different role.",
                role: existingRole,
            });
        }

        if (intent === "login") {
            if (role !== "Associate" && role !== "Operator") {
                return res.status(401).json({ success: false, code: "INVALID_CREDENTIALS", message: "Unable to sign in with this Google account." });
            }
            const model: any = role === "Operator" ? OperatorModel : AgentModel;
            const user: any = await model.findOne({ email });
            if (!user) {
                return res.status(404).json({ success: false, code: "ACCOUNT_NOT_FOUND", email, message: "Choose an account type to continue." });
            }

            const roleLower = String(role || "").toLowerCase();
            if (roleLower === "associate") {
                const registrationStatus = String((user as any).registrationStatus || "PENDING_REVIEW").toUpperCase();
                if (registrationStatus === "REJECTED") {
                    return sendRejectedAccountResponse(res, user);
                }
                if (registrationStatus === "APPROVED" && user.isActive === false) {
                    return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
                }
            } else {
                const registrationStatus = String((user as any).registrationStatus || "APPROVED").toUpperCase();
                if (registrationStatus === "REJECTED") {
                    return sendRejectedAccountResponse(res, user);
                }
                if (registrationStatus === "APPROVED" && user.isActive === false) {
                    return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
                }
            }

            const normalizedRole = roleLower === "operator" ? "Operator" : role;
            const userForToken = {
                ...user.toObject(),
                role: normalizedRole,
                associateCompany: (user as any).associateCompany,
            };
            await user.updateOne({ $set: { lastLoginAt: new Date() } });
            await issueAuthCookie(res, userForToken, rememberMe);
            return res.json({
                success: true,
                next: getAuthNextPath(user, normalizedRole),
                user: {
                    id: user._id,
                    email: user.email,
                    name: user.name,
                    role: normalizedRole,
                    registrationStatus: (user as any).registrationStatus || null,
                },
            });
        }

        if (intent === "register") {
            if (existingRole) {
                return res.status(409).json({
                    success: false,
                    code: "ACCOUNT_EXISTS",
                    message: "An account already exists for this email. Please sign in.",
                });
            }
            const suppliedSocialPhone = String(req.body?.phone || "").trim();
            const socialPhone = suppliedSocialPhone
                ? normalizePhoneInput({ rawPhone: suppliedSocialPhone, rawCountryCode: req.body?.phoneCountryCode })
                : { e164: DRAFT_PHONE_E164, countryCode: DRAFT_PHONE_COUNTRY, national: DRAFT_PHONE_NATIONAL };
            if (suppliedSocialPhone) {
                const phoneOwner = await Promise.all([OperatorModel.exists({ phone: socialPhone.e164, isDeleted: { $ne: true } }), AgentModel.exists({ phone: socialPhone.e164, isDeleted: { $ne: true } })]);
                if (phoneOwner.some(Boolean)) return res.status(409).json({ success: false, code: "ACCOUNT_EXISTS", message: "An account already uses this mobile number. Please sign in." });
            }
            const displayName = String(googlePayload.name || "").trim() || deriveDisplayName(email);
            const generatedPassword = generateRandomPassword();
            if (role === "Operator") {
                const operator = await OperatorModel.create({
                    name: displayName,
                    email,
                    phone: socialPhone.e164,
                    phoneCountryCode: socialPhone.countryCode,
                    phoneNational: socialPhone.national,
                    password: generatedPassword,
                    address: DRAFT_OPERATOR_ADDRESS,
                    authProvider: "GOOGLE",
                    googleSub: googlePayload.sub,
                    googleEmailVerified: Boolean(googlePayload.email_verified),
                    isEmailVerified: true,
                    onboardingComplete: false,
                });
                await VerificationModel.create({
                    userId: String(operator._id),
                    userType: "Operator",
                    method: "email",
                    code: "GOOGLE_VERIFIED",
                    expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
                    ipAddress: String(req.ip || ""),
                    userAgent: String(req.headers["user-agent"] || ""),
                    verified: true,
                });
                await issueAuthCookie(res, {
                    ...operator.toObject(),
                    role: "Operator",
                }, rememberMe);
                return res.json({
                    success: true,
                    user: { id: operator._id, email: operator.email, name: operator.name, role: "Operator" },
                });
            }

            const associate = await AgentModel.create({
                name: displayName,
                email,
                phone: socialPhone.e164,
                phoneCountryCode: socialPhone.countryCode,
                phoneNational: socialPhone.national,
                password: generatedPassword,
                authProvider: "GOOGLE",
                googleSub: googlePayload.sub,
                googleEmailVerified: Boolean(googlePayload.email_verified),
                isEmailVerified: true,
                onboardingComplete: false,
                hasCompany: false,
                companyMode: "none",
            });
            await VerificationModel.create({
                userId: String(associate._id),
                userType: "Associate",
                method: "email",
                code: "GOOGLE_VERIFIED",
                expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
                ipAddress: String(req.ip || ""),
                userAgent: String(req.headers["user-agent"] || ""),
                verified: true,
            });
            await issueAuthCookie(res, {
                ...associate.toObject(),
                role: "Associate",
                associateCompany: (associate as any).associateCompany,
            }, rememberMe);
            return res.json({
                success: true,
                user: { id: associate._id, email: associate.email, name: associate.name, role: "Associate" },
            });
        }

        return res.status(400).json({ success: false, message: "Invalid intent." });
    } catch (error: any) {
        return res.status(500).json({ success: false, message: error?.message || "Google auth failed." });
    }
};

export const authenticateApple = async (req: Request, res: Response) => {
    try {
        const identityToken = String(req.body?.identityToken || "").trim();
        const rawNonce = String(req.body?.rawNonce || "").trim() || undefined;
        const intent = String(req.body?.intent || "login").trim().toLowerCase();
        const rememberMe = Boolean(req.body?.rememberMe);
        let role = String(req.body?.role || "").trim();
        const suppliedName = String(req.body?.name || "").trim();
        if (!identityToken) return res.status(400).json({ success: false, code: "INVALID_REQUEST", message: "Apple identity token is required." });
        if (!['login', 'register'].includes(intent)) return res.status(400).json({ success: false, message: "Invalid intent." });
        if (intent === "register" && role !== "Associate" && role !== "Operator") {
            return res.status(400).json({ success: false, message: "Apple login is only enabled for Associate and Operator." });
        }

        const applePayload = await verifyAppleIdentityToken(identityToken, rawNonce);
        const bySubject = await Promise.all([
            OperatorModel.findOne({ appleSub: applePayload.sub }),
            AgentModel.findOne({ appleSub: applePayload.sub }),
        ]);
        const subjectUser = bySubject[0] || bySubject[1];
        const email = String(applePayload.email || subjectUser?.email || "").trim().toLowerCase();
        if (!email) return res.status(400).json({ success: false, code: "APPLE_EMAIL_REQUIRED", message: "Apple did not provide an email address. Remove OBAOL from Apple ID sign-in settings and try again." });

        const [admin, projectManager, inventoryManager, supportAgent, operatorExisting, associateExisting] = await Promise.all([
            AdminModel.findOne({ email }).select("_id").lean(),
            ProjectManagerModel.findOne({ email }).select("_id").lean(),
            InventoryManagerModel.findOne({ email }).select("_id").lean(),
            CustomerSupportAgentModel.findOne({ email }).select("_id").lean(),
            OperatorModel.findOne({ email }),
            AgentModel.findOne({ email }),
        ]);
        const existingRole = admin ? "Admin" : projectManager ? "ProjectManager" : inventoryManager ? "InventoryManager" : supportAgent ? "CustomerSupport" : operatorExisting ? "Operator" : associateExisting ? "Associate" : null;
        if (intent === "login" && (existingRole === "Associate" || existingRole === "Operator")) role = existingRole;
        if (existingRole && role && existingRole !== role) return res.status(409).json({ success: false, message: "Account exists under a different role.", role: existingRole });

        if (intent === "login") {
            if (role !== "Associate" && role !== "Operator") return res.status(401).json({ success: false, code: "INVALID_CREDENTIALS", message: "Unable to sign in with this Apple account." });
            const user: any = role === "Operator" ? operatorExisting : associateExisting;
            if (!user) return res.status(404).json({ success: false, message: "Account not found. Please sign up." });
            if (user.appleSub && user.appleSub !== applePayload.sub) return res.status(409).json({ success: false, code: "IDENTITY_CONFLICT", message: "This email is linked to another Apple account." });
            if (!user.appleSub) {
                if (!applePayload.email_verified) return res.status(409).json({ success: false, code: "EMAIL_NOT_VERIFIED", message: "Apple must verify the email before this account can be linked." });
                user.appleSub = applePayload.sub;
                user.appleEmailVerified = true;
            }
            const registrationStatus = String(user.registrationStatus || (role === "Operator" ? "APPROVED" : "PENDING_REVIEW")).toUpperCase();
            if (registrationStatus === "REJECTED") return sendRejectedAccountResponse(res, user);
            if (registrationStatus === "APPROVED" && user.isActive === false) return res.status(401).json({ message: "Account is inactive. Please contact support at info@support.obaol.com." });
            user.isEmailVerified = user.isEmailVerified || applePayload.email_verified;
            user.lastLoginAt = new Date();
            await user.save();
            const normalizedRole = role === "Operator" ? "Operator" : "Associate";
            await issueAuthCookie(res, { ...user.toObject(), role: normalizedRole, associateCompany: user.associateCompany }, rememberMe);
            return res.json({ success: true, next: getAuthNextPath(user, normalizedRole), user: { id: user._id, email: user.email, name: user.name, role: normalizedRole, registrationStatus: user.registrationStatus || null } });
        }

        if (existingRole) return res.status(409).json({ success: false, code: "ACCOUNT_EXISTS", message: "An account already exists for this email. Please sign in." });
        if (!applePayload.email_verified) return res.status(400).json({ success: false, code: "EMAIL_NOT_VERIFIED", message: "Apple did not provide a verified email." });
        const suppliedApplePhone = String(req.body?.phone || "").trim();
        const applePhone = suppliedApplePhone
            ? normalizePhoneInput({ rawPhone: suppliedApplePhone, rawCountryCode: req.body?.phoneCountryCode })
            : { e164: DRAFT_PHONE_E164, countryCode: DRAFT_PHONE_COUNTRY, national: DRAFT_PHONE_NATIONAL };
        if (role === "Associate" && (!suppliedApplePhone || !applePhone.e164 || applePhone.national.length < 7)) return res.status(400).json({ success: false, message: "A valid mobile number with country code is required." });
        if (suppliedApplePhone) {
            const applePhoneOwner = await Promise.all([OperatorModel.exists({ phone: applePhone.e164, isDeleted: { $ne: true } }), AgentModel.exists({ phone: applePhone.e164, isDeleted: { $ne: true } })]);
            if (applePhoneOwner.some(Boolean)) return res.status(409).json({ success: false, code: "ACCOUNT_EXISTS", message: "An account already uses this mobile number. Please sign in." });
        }
        const displayName = suppliedName || deriveDisplayName(email);
        const generatedPassword = generateRandomPassword();
        if (role === "Operator") {
            const operator: any = await OperatorModel.create({ name: displayName, email, phone: applePhone.e164, phoneCountryCode: applePhone.countryCode, phoneNational: applePhone.national, password: generatedPassword, address: DRAFT_OPERATOR_ADDRESS, authProvider: "APPLE", appleSub: applePayload.sub, appleEmailVerified: true, isEmailVerified: true, onboardingComplete: false });
            await VerificationModel.create({ userId: String(operator._id), userType: "Operator", method: "email", code: "APPLE_VERIFIED", expiresAt: new Date(Date.now() + 31536000000), ipAddress: String(req.ip || ""), userAgent: String(req.headers["user-agent"] || ""), verified: true });
            await issueAuthCookie(res, { ...operator.toObject(), role: "Operator" }, rememberMe);
            return res.json({ success: true, next: "/dashboard/onboarding", user: { id: operator._id, email, name: displayName, role: "Operator" } });
        }
        const associate: any = await AgentModel.create({ name: displayName, email, phone: applePhone.e164, phoneCountryCode: applePhone.countryCode, phoneNational: applePhone.national, password: generatedPassword, authProvider: "APPLE", appleSub: applePayload.sub, appleEmailVerified: true, isEmailVerified: true, onboardingComplete: false, hasCompany: false, companyMode: "none" });
        await VerificationModel.create({ userId: String(associate._id), userType: "Associate", method: "email", code: "APPLE_VERIFIED", expiresAt: new Date(Date.now() + 31536000000), ipAddress: String(req.ip || ""), userAgent: String(req.headers["user-agent"] || ""), verified: true });
        await issueAuthCookie(res, { ...associate.toObject(), role: "Associate", associateCompany: associate.associateCompany }, rememberMe);
        return res.json({ success: true, next: "/dashboard/onboarding", user: { id: associate._id, email, name: displayName, role: "Associate" } });
    } catch (error: any) {
        logger.warn("Apple authentication failed", { message: error?.message });
        return res.status(401).json({ success: false, message: "Apple authentication could not be verified." });
    }
};

/**
 * Register a new Associate
 * POST /auth/register
 */
export const registerAssociate = async (req: Request, res: Response) => {
    try {
        const {
            name,
            email,
            password,
            phone,
            phoneSecondary,
            associateInterests,
            designation,
            hasCompany,
            companyMode,
            associateCompanyId,
            company,
            contactPreference,
            contactNotes,
            associateAddress,
            associateGeoType,
            associateCountry,
            associateState,
            associateDistrict,
            associateDivision,
            associatePincodeEntry,
            referralCode,
            referralInvitationToken,
            trackedShareToken,
        } = req.body;

        // Input validation
        if (!name || !email || !password || !phone) {
            return res.status(400).json({
                success: false,
                message: "Name, email, phone, and password are required"
            });
        }

        // Validate email format
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({
                success: false,
                message: "Invalid email format"
            });
        }

        if (!isStrongAssociatePassword(password)) {
            return res.status(400).json({
                success: false,
                message: ASSOCIATE_PASSWORD_ERROR,
            });
        }

        // Check email uniqueness across all models (prevent email enumeration with generic error)
        const trimmedEmail = email.trim().toLowerCase();
        const normalizedPrimaryPhone = normalizePhoneInput({
            rawPhone: typeof phone === "object" ? phone?.value || phone?.e164 || "" : phone,
            rawCountryCode: typeof phone === "object" ? phone?.countryCode : req.body?.phoneCountryCode,
            rawNational: typeof phone === "object" ? phone?.national : req.body?.phoneNational,
        });
        const normalizedPhone = normalizedPrimaryPhone.e164;
        const normalizedPhoneSecondaryInput = normalizePhoneInput({
            rawPhone: typeof phoneSecondary === "object" ? phoneSecondary?.value || phoneSecondary?.e164 || "" : phoneSecondary,
            rawCountryCode: typeof phoneSecondary === "object" ? phoneSecondary?.countryCode : req.body?.phoneSecondaryCountryCode || normalizedPrimaryPhone.countryCode,
            rawNational: typeof phoneSecondary === "object" ? phoneSecondary?.national : req.body?.phoneSecondaryNational,
            fallbackCountryCode: normalizedPrimaryPhone.countryCode,
        });
        const normalizedPhoneSecondary = normalizedPhoneSecondaryInput.e164 || normalizedPhone;
        const normalizedAssociateInterests = normalizeAssociateInterests(associateInterests);
        const normalizedDesignation = String(designation || "").trim();
        const shouldLinkCompany =
            hasCompany === true ||
            String(hasCompany || "").toLowerCase() === "true" ||
            String(hasCompany || "").toLowerCase() === "yes" ||
            String(hasCompany || "") === "1";

        if (!shouldLinkCompany) {
            return res.status(400).json({
                success: false,
                message: "Associate registration requires an existing or newly registered company. Individuals should register as Operators."
            });
        }

        if (!normalizedPhone) {
            return res.status(400).json({
                success: false,
                message: "Valid phone number is required"
            });
        }
        if (isRepeatedDigitPhone(normalizedPrimaryPhone.national)) {
            return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
        }
        if (normalizedPhoneSecondaryInput.e164 && isRepeatedDigitPhone(normalizedPhoneSecondaryInput.national)) {
            return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
        }
        if (normalizedAssociateInterests.length > 6) {
            return res.status(400).json({
                success: false,
                message: "You can select up to 6 functions."
            });
        }

        const existingAssociate = await AgentModel.findOne({ email: trimmedEmail }).select("_id registrationStatus reviewNotes");
        const existingAdmin = await AdminModel.findOne({ email: trimmedEmail });
        const existingOperator = await OperatorModel.findOne({ email: trimmedEmail }).select("_id registrationStatus reviewNotes");

        if (String((existingAssociate as any)?.registrationStatus || "").toUpperCase() === "REJECTED") {
            return sendRejectedAccountResponse(res, existingAssociate);
        }
        if (String((existingOperator as any)?.registrationStatus || "").toUpperCase() === "REJECTED") {
            return sendRejectedAccountResponse(res, existingOperator);
        }

        if (existingAssociate || existingAdmin || existingOperator) {
            return res.status(400).json({
                success: false,
                message: "Registration failed. This email is already registered."
            });
        }

        let designationId: string | null = null;
        if (normalizedDesignation) {
            if (!mongoose.Types.ObjectId.isValid(normalizedDesignation)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid designation selected."
                });
            }
            const designationExists = await DesignationModel.findById(normalizedDesignation).select("_id name");
            if (!designationExists) {
                return res.status(400).json({
                    success: false,
                    message: "Selected designation was not found."
                });
            }
            designationId = String(designationExists._id);
        }

        const resolvedShare = trackedShareToken ? await AssociateReferralShareService.validateForRegistration(trackedShareToken, referralCode) : null;
        const resolvedReferral = await AssociateReferralService.resolveCode(resolvedShare?.company.referralCode || referralCode);
        if (resolvedReferral.type === "invalid") {
            return res.status(400).json({ success: false, message: "Invalid referral code. Please check and try again." });
        }
        const assignedOperatorId: any = resolvedReferral.type === "operator" ? resolvedReferral.operatorId : null;
        if (referralInvitationToken) {
            if (resolvedReferral.type !== "associate_company" || companyMode !== "new") {
                return res.status(400).json({ success: false, message: "Referral invitations can only be used while registering a new company." });
            }
            await AssociateReferralService.validateInvitation(referralInvitationToken, resolvedReferral.companyId);
        }

        let linkedCompanyId: any = null;
        let createdCompanyId: any = null;
        let createdCompanyNotice: { id: string; name: string; email: string } | null = null;
        const notificationWarnings: string[] = [];

        if (shouldLinkCompany) {
            if (companyMode !== "existing" && companyMode !== "new") {
                return res.status(400).json({
                    success: false,
                    message: "Please choose whether company is existing or new."
                });
            }
            if (companyMode === "existing") {
                if (!associateCompanyId) {
                    return res.status(400).json({
                        success: false,
                        message: "Please select an existing company."
                    });
                }
                const existingCompany = await AssociateCompanyModel.findById(associateCompanyId).select("_id");
                if (!existingCompany) {
                    return res.status(404).json({
                        success: false,
                        message: "Selected company was not found."
                    });
                }
                // Selecting an existing company is a request, never authorization.
                linkedCompanyId = null;
            } else if (companyMode === "new") {
                const companyName = String(company?.name || "").trim();
                const companyEmail = String(company?.email || "").trim().toLowerCase();
                const normalizedCompanyPrimaryPhone = normalizePhoneInput({
                    rawPhone: typeof company?.phone === "object" ? company?.phone?.value || company?.phone?.e164 || "" : company?.phone,
                    rawCountryCode: typeof company?.phone === "object" ? company?.phone?.countryCode : company?.phoneCountryCode,
                    rawNational: typeof company?.phone === "object" ? company?.phone?.national : company?.phoneNational,
                });
                const companyPhone = normalizedCompanyPrimaryPhone.e164;
                if (isRepeatedDigitPhone(normalizedCompanyPrimaryPhone.national)) {
                    return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
                }
                const selectedFunctionIdsRaw = Array.isArray(company?.providedFunctionIds) ? company.providedFunctionIds : [];
                const selectedFunctionIds: string[] = Array.from(new Set<string>(selectedFunctionIdsRaw
                    .map((id: any) => String(id || "").trim())
                    .filter((id: string) => mongoose.Types.ObjectId.isValid(id))));
                const selectedFunctionPrioritiesRaw = Array.isArray(company?.providedFunctionPriorities) ? company.providedFunctionPriorities : [];
                const selectedFunctionPriorities: string[] = Array.from(new Set<string>(selectedFunctionPrioritiesRaw
                    .map((id: any) => String(id || "").trim())
                    .filter((id: string) => mongoose.Types.ObjectId.isValid(id))));
                const soughtFunctionIds: string[] = Array.from(new Set<string>((Array.isArray(company?.soughtFunctionIds) ? company.soughtFunctionIds : [])
                    .map((id: any) => String(id || "").trim())
                    .filter((id: string) => mongoose.Types.ObjectId.isValid(id))));
                const soughtFunctionPriorities: string[] = Array.from(new Set<string>((Array.isArray(company?.soughtFunctionPriorities) ? company.soughtFunctionPriorities : [])
                    .map((id: any) => String(id || "").trim())
                    .filter((id: string) => mongoose.Types.ObjectId.isValid(id))));
                const selectedSubFunctionIdsRaw = Array.isArray(company?.subFunctionIds) ? company.subFunctionIds : [];
                const selectedSubFunctionIds = selectedSubFunctionIdsRaw
                    .map((id: any) => String(id || "").trim())
                    .filter((id: string) => mongoose.Types.ObjectId.isValid(id));
                const companyAddress = String(company?.address || "").trim();
                const companyGstin = normalizeCompanyIdentifier(company?.gstin);
                const companyIecCode = normalizeCompanyIdentifier(company?.iecCode);
                const companyCin = normalizeCompanyIdentifier(company?.cin);
                const companyLegalRegistrationNumber = String(company?.legalRegistrationNumber || "").trim();
                const companyLegalComplianceInfo = String(company?.legalComplianceInfo || "").trim();
                const companyGeoType = String(company?.geoType || "INDIAN").toUpperCase() === "INTERNATIONAL" ? "INTERNATIONAL" : "INDIAN";
                const companyCountry = String(company?.country || "").trim();
                const companyState = String(company?.state || "").trim();
                const companyDistrict = String(company?.district || "").trim();
                const companyDivision = String(company?.division || "").trim();
                const companyPincodeEntry = String(company?.pincodeEntry || "").trim();

                if (!companyName || !companyEmail || !companyPhone) {
                    return res.status(400).json({
                        success: false,
                        message: "Company name, company email, and company phone are required."
                    });
                }
                if (!companyAddress) {
                    return res.status(400).json({
                        success: false,
                        message: "Company address is required."
                    });
                }
                if (!selectedFunctionIds.length || !soughtFunctionIds.length) {
                    return res.status(400).json({
                        success: false,
                        message: "Please select at least one provided and one sought capability."
                    });
                }
                if (selectedFunctionIds.length > 6 || soughtFunctionIds.length > 6) {
                    return res.status(400).json({
                        success: false,
                        message: "You can select up to 6 capabilities in each section."
                    });
                }
                if (selectedFunctionPriorities.length > 3 || soughtFunctionPriorities.length > 3) {
                    return res.status(400).json({
                        success: false,
                        message: "You can select up to 3 priorities."
                    });
                }
                if (selectedFunctionPriorities.length && !selectedFunctionPriorities.every((id: string) => selectedFunctionIds.includes(id))) {
                    return res.status(400).json({
                        success: false,
                        message: "Priorities must be part of selected categories."
                    });
                }
                if (soughtFunctionPriorities.length && !soughtFunctionPriorities.every((id: string) => soughtFunctionIds.includes(id))) {
                    return res.status(400).json({ success: false, message: "Sought priorities must be part of sought capabilities." });
                }
                if (companyGstin && (!GST_REGEX.test(companyGstin) || !hasValidGstinChecksum(companyGstin))) {
                    return res.status(400).json({
                        success: false,
                        message: "Invalid GST number format."
                    });
                }
                if (companyIecCode && !IEC_REGEX.test(companyIecCode)) {
                    return res.status(400).json({
                        success: false,
                        message: "Invalid IEC code format."
                    });
                }
                if (companyCin && !CIN_REGEX.test(companyCin)) {
                    return res.status(400).json({
                        success: false,
                        message: "Invalid CIN format."
                    });
                }
                const gstVerification = companyGeoType === "INDIAN"
                    ? await resolveGstVerification(company, companyGstin)
                    : { gstVerificationStatus: "UNVERIFIED" };

                let resolvedCompanyCountryId: any = undefined;
                if (companyGeoType === "INDIAN") {
                    if (!companyState || !companyDistrict || !companyDivision) {
                        return res.status(400).json({
                            success: false,
                            message: "For Indian company, state, district, and division are required."
                        });
                    }
                    const stateExists = await StateModel.findById(companyState).select("_id");
                    if (!stateExists) {
                        return res.status(400).json({
                            success: false,
                            message: "Invalid company state."
                        });
                    }
                    const districtExists = await DistrictModel.findOne({ _id: companyDistrict, state: companyState }).select("_id");
                    if (!districtExists) {
                        return res.status(400).json({
                            success: false,
                            message: "Invalid district for selected state."
                        });
                    }
                    const divisionExists = await DivisionModel.findOne({ _id: companyDivision, district: companyDistrict }).select("_id");
                    if (!divisionExists) {
                        return res.status(400).json({
                            success: false,
                            message: "Invalid division for selected district."
                        });
                    }
                    if (companyPincodeEntry) {
                        const pincodeExists = await PincodeEntryModel.findOne({ _id: companyPincodeEntry, division: companyDivision }).select("_id");
                        if (!pincodeExists) {
                            return res.status(400).json({
                                success: false,
                                message: "Invalid pincode entry for selected division."
                            });
                        }
                    }
                } else {
                    if (!companyCountry) {
                        return res.status(400).json({
                            success: false,
                            message: "For international company, country name is required."
                        });
                    }
                    const countryExists: any = await resolveCountry(companyCountry);
                    if (!countryExists) {
                        return res.status(400).json({
                            success: false,
                            message: "Invalid country. Please enter a valid country name."
                        });
                    }
                    resolvedCompanyCountryId = countryExists._id;
                    if (!companyLegalRegistrationNumber || !companyLegalComplianceInfo) {
                        return res.status(400).json({
                            success: false,
                            message: "For international company, legal number and legal information are required."
                        });
                    }
                }

                const duplicateCompanyByEmail = await AssociateCompanyModel.findOne({ email: companyEmail }).select("_id");
                if (duplicateCompanyByEmail) {
                    if (resolvedReferral.type === "associate_company") {
                        return res.status(400).json({ success: false, message: "This company already exists and cannot be assigned a new associate referrer." });
                    }
                    linkedCompanyId = duplicateCompanyByEmail._id;
                } else {
                    const normalizedCompanySecondaryPhone = normalizePhoneInput({
                        rawPhone: typeof company?.phoneSecondary === "object" ? company?.phoneSecondary?.value || company?.phoneSecondary?.e164 || "" : company?.phoneSecondary,
                        rawCountryCode: typeof company?.phoneSecondary === "object" ? company?.phoneSecondary?.countryCode : company?.phoneSecondaryCountryCode || normalizedCompanyPrimaryPhone.countryCode,
                        rawNational: typeof company?.phoneSecondary === "object" ? company?.phoneSecondary?.national : company?.phoneSecondaryNational,
                        fallbackCountryCode: normalizedCompanyPrimaryPhone.countryCode,
                    });
                    if (normalizedCompanySecondaryPhone.e164 && isRepeatedDigitPhone(normalizedCompanySecondaryPhone.national)) {
                        return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
                    }
                    const createdCompany = await AssociateCompanyModel.create({
                        name: (gstVerification as any).name || companyName,
                        email: companyEmail,
                        gstin: companyGstin || undefined,
                        iecCode: companyGeoType === "INDIAN" ? (companyIecCode || undefined) : undefined,
                        cin: companyGeoType === "INDIAN" ? (companyCin || undefined) : undefined,
                        legalRegistrationNumber: companyGeoType === "INTERNATIONAL" ? companyLegalRegistrationNumber : undefined,
                        legalComplianceInfo: companyGeoType === "INTERNATIONAL" ? companyLegalComplianceInfo : undefined,
                        phone: companyPhone,
                        phoneCountryCode: normalizedCompanyPrimaryPhone.countryCode,
                        phoneNational: normalizedCompanyPrimaryPhone.national,
                        phoneSecondary: normalizedCompanySecondaryPhone.e164 || companyPhone,
                        phoneSecondaryCountryCode: normalizedCompanySecondaryPhone.countryCode || normalizedCompanyPrimaryPhone.countryCode,
                        phoneSecondaryNational: normalizedCompanySecondaryPhone.national || normalizedCompanyPrimaryPhone.national,
                        geoType: companyGeoType,
                        country: companyGeoType === "INTERNATIONAL" ? resolvedCompanyCountryId : undefined,
                        address: (gstVerification as any).address || companyAddress,
                        ...gstVerification,
                        state: companyGeoType === "INDIAN" ? (companyState || undefined) : undefined,
                        district: companyGeoType === "INDIAN" ? (companyDistrict || undefined) : undefined,
                        division: companyGeoType === "INDIAN" ? (companyDivision || undefined) : undefined,
                        pincodeEntry: companyGeoType === "INDIAN" ? (companyPincodeEntry || undefined) : undefined,
                        providedCapabilities: [],
                        soughtCapabilities: [],
                        registrationStatus: "PENDING_REVIEW",
                        isApproved: false,
                        assignedOperator: assignedOperatorId || undefined,
                        ...(resolvedReferral.type === "associate_company" ? {
                            referralCode: await AssociateReferralService.generateCompanyReferralCode(),
                            referredByCompanyId: resolvedReferral.companyId,
                            referralCodeUsed: resolvedReferral.code,
                            referralCapturedAt: new Date(),
                            ...(resolvedShare ? { referralShareId: resolvedShare.share._id } : {}),
                        } : {}),
                    });
                    if (referralInvitationToken && resolvedReferral.type === "associate_company") {
                        await AssociateReferralService.claimInvitation(referralInvitationToken, resolvedReferral.companyId, createdCompany._id);
                    }
                    if (trackedShareToken && resolvedShare) await AssociateReferralShareService.recordSignup(trackedShareToken, createdCompany._id);
                    linkedCompanyId = createdCompany._id;
                    createdCompanyId = createdCompany._id;
                    createdCompanyNotice = {
                        id: String(createdCompany._id),
                        name: String(createdCompany.name || companyName),
                        email: String(createdCompany.email || companyEmail),
                    };
                    if (selectedFunctionIds.length) {
                        await syncCompanyFunctions({
                            companyId: linkedCompanyId,
                            selectedFunctionIds,
                            selectedFunctionPriorities,
                        });
                    }
                    await syncCompanyFunctions({ companyId: linkedCompanyId, selectedFunctionIds: soughtFunctionIds, selectedFunctionPriorities: soughtFunctionPriorities, kind: "sought" });
                }
            }
        }

        let resolvedAssociateCountryId: any = undefined;
        let finalAssociateState: any = undefined;
        let finalAssociateDistrict: any = undefined;
        let finalAssociateDivision: any = undefined;
        let finalAssociatePincode: any = undefined;
        let finalAssociateGeoType = "INDIAN";

        if (!shouldLinkCompany) {
            finalAssociateGeoType = String(associateGeoType || "INDIAN").toUpperCase() === "INTERNATIONAL" ? "INTERNATIONAL" : "INDIAN";
            if (!associateAddress || !String(associateAddress).trim()) {
                return res.status(400).json({ success: false, message: "Address is required for individuals." });
            }
            if (finalAssociateGeoType === "INDIAN") {
                if (!associateState || !associateDistrict || !associateDivision) {
                    return res.status(400).json({ success: false, message: "For Indian address, state, district, and division are required." });
                }
                const stateExists = await StateModel.findById(associateState).select("_id");
                if (!stateExists) return res.status(400).json({ success: false, message: "Invalid state." });
                const districtExists = await DistrictModel.findOne({ _id: associateDistrict, state: associateState }).select("_id");
                if (!districtExists) return res.status(400).json({ success: false, message: "Invalid district." });
                const divisionExists = await DivisionModel.findOne({ _id: associateDivision, district: associateDistrict }).select("_id");
                if (!divisionExists) return res.status(400).json({ success: false, message: "Invalid division." });
                if (associatePincodeEntry) {
                    const pincodeExists = await PincodeEntryModel.findOne({ _id: associatePincodeEntry, division: associateDivision }).select("_id");
                    if (!pincodeExists) return res.status(400).json({ success: false, message: "Invalid pincode." });
                }
                finalAssociateState = associateState;
                finalAssociateDistrict = associateDistrict;
                finalAssociateDivision = associateDivision;
                finalAssociatePincode = associatePincodeEntry || undefined;
            } else {
                if (!associateCountry) return res.status(400).json({ success: false, message: "For international address, country is required." });
                const countryExists: any = await resolveCountry(associateCountry);
                if (!countryExists) return res.status(400).json({ success: false, message: "Invalid country." });
                resolvedAssociateCountryId = countryExists._id;
            }
        }

        // Create Associate in pending-review mode.
        const newAssociate = await AgentModel.create({
            name: name.trim(),
            email: trimmedEmail,
            phone: normalizedPhone,
            phoneCountryCode: normalizedPrimaryPhone.countryCode,
            phoneNational: normalizedPrimaryPhone.national,
            phoneSecondary: normalizedPhoneSecondary,
            phoneSecondaryCountryCode: normalizedPhoneSecondaryInput.countryCode || normalizedPrimaryPhone.countryCode,
            phoneSecondaryNational: normalizedPhoneSecondaryInput.national || normalizedPrimaryPhone.national,
            associateInterests: normalizedAssociateInterests,
            designation: designationId || undefined,
            associateCompany: linkedCompanyId || null,
            hasCompany: Boolean(linkedCompanyId),
            companyMode: linkedCompanyId ? (companyMode === "new" ? "new" : "existing") : "none",
            address: !shouldLinkCompany ? String(associateAddress).trim() : undefined,
            geoType: !shouldLinkCompany ? finalAssociateGeoType : undefined,
            country: !shouldLinkCompany && finalAssociateGeoType === "INTERNATIONAL" ? resolvedAssociateCountryId : undefined,
            state: !shouldLinkCompany && finalAssociateGeoType === "INDIAN" ? finalAssociateState : undefined,
            district: !shouldLinkCompany && finalAssociateGeoType === "INDIAN" ? finalAssociateDistrict : undefined,
            division: !shouldLinkCompany && finalAssociateGeoType === "INDIAN" ? finalAssociateDivision : undefined,
            pincodeEntry: !shouldLinkCompany && finalAssociateGeoType === "INDIAN" ? finalAssociatePincode : undefined,
            password: password, // Plugin will hash this on save/create
            authProvider: String(req.body?.authProvider || "LOCAL").toUpperCase() === "GOOGLE" ? "GOOGLE" : "LOCAL",
            googleSub: req.body?.googleSub || null,
            googleEmailVerified: Boolean(req.body?.googleEmailVerified),
            role: "Associate",
            isActive: false,
            isEmailVerified: Boolean(req.body?.isEmailVerified) || false,
            isPhoneVerified: false,
            isOneToOneVerified: false,
            isCompanyVerified: false,
            registrationStatus: "PENDING_REVIEW",
            onboardingContactPreference: String(contactPreference || "phone").toLowerCase() === "email" ? "email" : "phone",
            onboardingContactNotes: String(contactNotes || "").trim(),
            registrationSource: "SELF_REGISTERED",
            assignedOperator: assignedOperatorId || undefined,
        });

        if (shouldLinkCompany && companyMode === "existing") {
            const membershipRequest: any = await CompanyMembershipRequestModel.create({
                requesterId: newAssociate._id,
                companyId: associateCompanyId,
                requestedRole: "STAFF",
            });
            await CompanyGovernanceAuditModel.create({ companyId: associateCompanyId, actorId: newAssociate._id, targetId: membershipRequest._id, action: "MEMBERSHIP_REQUEST_CREATED", details: { requestedRole: "STAFF" } });
            await notifyCompanyMembershipApprovers({ requestId: membershipRequest._id, companyId: associateCompanyId, requesterId: newAssociate._id, requesterName: String(newAssociate.name || name) }).catch((error: any) => {
                logger.warn("Company membership approver notification failed", { requestId: String(membershipRequest._id), error: error?.message || String(error) });
            });
        }

        if (createdCompanyId) {
            await AssociateCompanyModel.updateOne(
                { _id: createdCompanyId },
                { $set: { supervisor: newAssociate._id } }
            );
        }

        if (createdCompanyNotice) {
            try {
                await sendCompanyRegistrationNoticeEmail({
                    toEmail: createdCompanyNotice.email,
                    companyId: createdCompanyNotice.id,
                    companyName: createdCompanyNotice.name,
                    associateName: String(newAssociate.name || name),
                    associateEmail: String(newAssociate.email || trimmedEmail),
                    supportEmail: "info@support.obaol.com",
                });
            } catch (err: any) {
                const warning = `Failed to send company registration notice to ${createdCompanyNotice.email}: ${err?.message || "unknown error"}`;
                notificationWarnings.push(warning);
                logger.warn("Company registration notice failed", {
                    companyId: createdCompanyNotice.id,
                    error: err?.message || String(err),
                });
            }
        }

        // Notify admins about new pending approvals
        try {
            const recipients = new Map<string, "Admin" | "Operator" | "Associate">();
            await notificationService.addAdmins(recipients);

            if (createdCompanyId) {
                await notificationService.createNotifications({
                    recipientMap: recipients,
                    createdByUserId: null,
                    type: NotificationTypes.APPROVAL_REQUESTED,
                    title: "New company approval request",
                    message: "A company registration is pending approval.",
                    entityType: NotificationEntityTypes.APPROVAL,
                    entityId: createdCompanyId,
                    route: "/dashboard/approvals",
                    payload: { companyId: createdCompanyId },
                    priority: "high",
                });
            }

            await notificationService.createNotifications({
                recipientMap: recipients,
                createdByUserId: null,
                type: NotificationTypes.APPROVAL_REQUESTED,
                title: "New associate approval request",
                message: "An associate registration is pending approval.",
                entityType: NotificationEntityTypes.APPROVAL,
                entityId: newAssociate._id,
                route: "/dashboard/approvals",
                payload: { associateId: newAssociate._id },
                priority: "high",
            });
        } catch (err) {
            logger.warn("Approval notification failed", { error: (err as any)?.message || String(err) });
        }

        // Return success (no auto-login for security)
        res.locals.createdUserId = newAssociate._id;
        res.status(201).json({
            success: true,
            message: "Registration submitted. Our team will contact you after verification review.",
            associate: {
                id: newAssociate._id,
                name: newAssociate.name,
                email: newAssociate.email,
                phone: newAssociate.phone,
                phoneCountryCode: (newAssociate as any).phoneCountryCode || normalizedPrimaryPhone.countryCode,
                phoneNational: (newAssociate as any).phoneNational || normalizedPrimaryPhone.national,
                associateInterests: (newAssociate as any).associateInterests || [],
                associateCompany: linkedCompanyId || null,
                registrationStatus: "PENDING_REVIEW",
                contactPreference: String(contactPreference || "phone"),
                contactNotes: String(contactNotes || ""),
            },
            ...(notificationWarnings.length ? { notificationWarnings } : {}),
        });

    } catch (error: any) {
        console.error("Registration error:", error);

        return sendNormalizedAuthError(res, error, "Registration failed. Please try again later.");
    }
};

export const startOnboarding = async (req: Request, res: Response) => {
    try {
        const emailRaw = String(req.body?.email || "").trim().toLowerCase();
        const role = String(req.body?.role || "").trim();
        const requireDualVerification = role === "Associate" && featureFlags.associateWhatsappIntegration && Boolean(String(process.env.ACCOUNT_VERIFICATION_ROLLOUT_AT || "").trim());
        const suppliedPhone = String(req.body?.phone || "").trim();
        const normalizedPhone = suppliedPhone
            ? normalizePhoneInput({ rawPhone: suppliedPhone, rawCountryCode: req.body?.phoneCountryCode })
            : { e164: DRAFT_PHONE_E164, countryCode: DRAFT_PHONE_COUNTRY, national: DRAFT_PHONE_NATIONAL };
        const now = Date.now();
        const draftWindowMs = 2 * 60 * 60 * 1000; // 2 hours
        const safeResponse = { success: true, message: "If this email is eligible, a verification code has been sent." };
        const accountExistsResponse = {
            success: false,
            code: "ACCOUNT_EXISTS",
            message: "An account already exists for this email. Please sign in.",
        };

        if (!emailRaw || (requireDualVerification && (!suppliedPhone || !normalizedPhone.e164 || normalizedPhone.national.length < 7)) || !role) {
            return res.status(400).json({ success: false, message: requireDualVerification ? "Email, international mobile number, and role are required." : "Email and role are required." });
        }
        if (role !== "Associate" && role !== "Operator") {
            return res.status(400).json({ success: false, message: "Role must be Associate or Operator." });
        }

        const [admin, projectManager, inventoryManager, supportAgent, operator, associate, phoneOperator, phoneAssociate] = await Promise.all([
            AdminModel.findOne({ email: emailRaw }).select("_id").lean(),
            ProjectManagerModel.findOne({ email: emailRaw }).select("_id").lean(),
            InventoryManagerModel.findOne({ email: emailRaw }).select("_id").lean(),
            CustomerSupportAgentModel.findOne({ email: emailRaw }).select("_id").lean(),
            OperatorModel.findOne({ email: emailRaw }).select("_id onboardingComplete authProvider registrationSource createdAt isEmailVerified registrationStatus reviewNotes isActive isDeleted").lean(),
            AgentModel.findOne({ email: emailRaw }).select("_id onboardingComplete authProvider registrationSource createdAt isEmailVerified registrationStatus reviewNotes isActive isDeleted").lean(),
            suppliedPhone ? OperatorModel.findOne({ phone: normalizedPhone.e164, isDeleted: { $ne: true } }).select("_id").lean() : Promise.resolve(null),
            suppliedPhone ? AgentModel.findOne({ phone: normalizedPhone.e164, isDeleted: { $ne: true } }).select("_id").lean() : Promise.resolve(null),
        ]);

        const isDraftWithinWindow = (user: any) => {
            if (!user) return false;
            if (user.onboardingComplete) return false;
            if (user.isEmailVerified === true) return false;
            if (String(user.authProvider || "LOCAL").toUpperCase() !== "LOCAL") return false;
            if (String(user.registrationSource || "SELF_REGISTERED").toUpperCase() !== "SELF_REGISTERED") return false;
            if (!user.createdAt) return false;
            const createdAt = new Date(user.createdAt).getTime();
            return now - createdAt <= draftWindowMs;
        };

        let operatorDoc: any = operator;
        let associateDoc: any = associate;

        if (role === "Operator" && operatorDoc && isDraftWithinWindow(operatorDoc)) {
            await Promise.all([
                OperatorModel.deleteOne({ _id: operatorDoc._id }),
                VerificationModel.deleteMany({ userId: String(operatorDoc._id) }),
            ]);
            operatorDoc = null;
        }

        if (role === "Associate" && associateDoc && isDraftWithinWindow(associateDoc)) {
            await Promise.all([
                AgentModel.deleteOne({ _id: associateDoc._id }),
                VerificationModel.deleteMany({ userId: String(associateDoc._id) }),
            ]);
            associateDoc = null;
        }

        const existingRole = admin ? "Admin"
            : projectManager ? "ProjectManager"
            : inventoryManager ? "InventoryManager"
            : supportAgent ? "CustomerSupport"
            : operatorDoc ? "Operator"
            : associateDoc ? "Associate"
            : null;
        const phoneBelongsToRestartedDraft = (phoneOperator && operator && String(phoneOperator._id) === String(operator._id) && !operatorDoc)
            || (phoneAssociate && associate && String(phoneAssociate._id) === String(associate._id) && !associateDoc);
        if (existingRole || ((phoneOperator || phoneAssociate) && !phoneBelongsToRestartedDraft)) {
            res.setHeader("Cache-Control", "no-store");
            return res.status(409).json(accountExistsResponse);
        }

        const displayName = deriveDisplayName(emailRaw);
        const generatedPassword = generateRandomPassword();

        if (role === "Operator") {
            const newOperator = await OperatorModel.create({
                name: displayName,
                email: emailRaw,
                phone: normalizedPhone.e164,
                phoneCountryCode: normalizedPhone.countryCode,
                phoneNational: normalizedPhone.national,
                password: generatedPassword,
                address: DRAFT_OPERATOR_ADDRESS,
                authProvider: "LOCAL",
                isEmailVerified: false,
                onboardingComplete: false,
            });
            issueEmailVerificationCookie(res, { ...newOperator.toObject(), role: "Operator" });
            await verificationService.initiateVerification(
                String(newOperator._id), "Operator", "email",
                String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown"),
                String(req.headers["user-agent"] || "unknown"), emailRaw, req.language,
                { authEmailType: "signup_otp" }
            );
            return res.json(safeResponse);
        }

        const newAssociate = await AgentModel.create({
            name: displayName,
            email: emailRaw,
            phone: normalizedPhone.e164,
            phoneCountryCode: normalizedPhone.countryCode,
            phoneNational: normalizedPhone.national,
            password: generatedPassword,
            authProvider: "LOCAL",
            isEmailVerified: false,
            onboardingComplete: false,
            hasCompany: false,
            companyMode: "none",
        });
        issueEmailVerificationCookie(res, { ...newAssociate.toObject(), role: "Associate" });
        await verificationService.initiateVerification(
            String(newAssociate._id), "Associate", "email",
            String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown"),
            String(req.headers["user-agent"] || "unknown"), emailRaw, req.language,
            { authEmailType: "signup_otp" }
        );
        return res.json(safeResponse);
    } catch (error: any) {
        if (error?.code === 11000) {
            res.setHeader("Cache-Control", "no-store");
            return res.status(409).json({
                success: false,
                code: "ACCOUNT_EXISTS",
                message: "An account already exists for this email. Please sign in.",
            });
        }
        return res.status(500).json({ success: false, message: error?.message || "Failed to start onboarding." });
    }
};

export const completeOnboarding = async (req: Request, res: Response) => {
    try {
        const role = String(req.body?.role || req.user?.role || "").trim();
        const roleLower = role.toLowerCase();
        const userId = String(req.user?.id || "");

        if (!userId || !role) {
            return res.status(400).json({ success: false, message: "Invalid session." });
        }

        if (roleLower === "associate") {
            const associate = await AgentModel.findById(userId);
            if (!associate) {
                return res.status(404).json({ success: false, message: "Associate not found." });
            }

            const {
                name,
                email,
                phone,
                phoneCountryCode,
                phoneNational,
                phoneSecondary,
                phoneSecondaryCountryCode,
                phoneSecondaryNational,
                designation,
                hasCompany,
                companyMode,
                associateCompanyId,
                company,
                contactPreference,
                contactNotes,
                associateAddress,
                associateGeoType,
                associateCountry,
                associateState,
                associateDistrict,
                associateDivision,
                associatePincodeEntry,
                referralCode,
                referralInvitationToken,
                trackedShareToken,
                password,
            } = req.body || {};
            let createdCompanyNotice: { id: string; name: string; email: string } | null = null;
            const notificationWarnings: string[] = [];

            if (!(hasCompany === true || String(hasCompany || "").toLowerCase() === "yes" || String(hasCompany || "").toLowerCase() === "true")) {
                return res.status(400).json({
                    success: false,
                    message: "Associate onboarding requires an existing or newly registered company. Individuals should register as Operators."
                });
            }

            if (!name || !email || !phone) {
                return res.status(400).json({ success: false, message: "Name, email, and phone are required." });
            }
            const verifiedEmail = await hasVerifiedOnboardingEmail(associate, "Associate", email);
            if (!verifiedEmail.ok) {
                return res.status(400).json({ success: false, message: verifiedEmail.message });
            }
            if (featureFlags.associateWhatsappIntegration && String(process.env.ACCOUNT_VERIFICATION_ROLLOUT_AT || "").trim()) {
                const verifiedPhone = hasVerifiedOnboardingPhone(associate, phone, phoneCountryCode, phoneNational);
                if (!verifiedPhone.ok) return res.status(400).json({ success: false, message: verifiedPhone.message });
            }

            if (String(associate.authProvider || "LOCAL").toUpperCase() !== "GOOGLE") {
                if (!password) {
                    return res.status(400).json({ success: false, message: "Password is required." });
                }
                if (!isStrongAssociatePassword(password)) {
                    return res.status(400).json({ success: false, message: ASSOCIATE_PASSWORD_ERROR });
                }
                (associate as any).password = String(password);
            }

            const normalizedPrimary = normalizePhoneInput({
                rawPhone: phone,
                rawCountryCode: phoneCountryCode,
                rawNational: phoneNational,
            });
            const normalizedSecondary = normalizePhoneInput({
                rawPhone: phoneSecondary || phone,
                rawCountryCode: phoneSecondaryCountryCode || normalizedPrimary.countryCode,
                rawNational: phoneSecondaryNational,
                fallbackCountryCode: normalizedPrimary.countryCode,
            });
            if (!normalizedPrimary.e164) {
                return res.status(400).json({ success: false, message: "Valid phone number is required." });
            }
            if (isRepeatedDigitPhone(normalizedPrimary.national)) {
                return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
            }
            const hasSecondaryPhone = Boolean(phoneSecondary || phoneSecondaryNational);
            if (hasSecondaryPhone && isRepeatedDigitPhone(normalizedSecondary.national)) {
                return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
            }

            associate.name = String(name).trim();
            associate.email = String(email).trim().toLowerCase();
            associate.phone = normalizedPrimary.e164;
            associate.phoneCountryCode = normalizedPrimary.countryCode;
            associate.phoneNational = normalizedPrimary.national;
            associate.phoneSecondary = normalizedSecondary.e164 || normalizedPrimary.e164;
            associate.phoneSecondaryCountryCode = normalizedSecondary.countryCode || normalizedPrimary.countryCode;
            associate.phoneSecondaryNational = normalizedSecondary.national || normalizedPrimary.national;
            associate.designation = designation || null;
            associate.onboardingContactPreference = String(contactPreference || "phone").toLowerCase() === "email" ? "email" : "phone";
            associate.onboardingContactNotes = String(contactNotes || "").trim();
            associate.address = String(associateAddress || "").trim();
            associate.geoType = (String(associateGeoType || "INDIAN").toUpperCase() === "INTERNATIONAL"
                ? "INTERNATIONAL"
                : "INDIAN");
            associate.country = associate.geoType === "INTERNATIONAL" ? associateCountry || null : null;
            associate.state = associate.geoType === "INDIAN" ? associateState || null : null;
            associate.district = associate.geoType === "INDIAN" ? associateDistrict || null : null;
            associate.division = associate.geoType === "INDIAN" ? associateDivision || null : null;
            associate.pincodeEntry = associate.geoType === "INDIAN" ? associatePincodeEntry || null : null;
            associate.hasCompany = Boolean(hasCompany);
            const normalizedCompanyMode = String(companyMode || "existing").toLowerCase();
            associate.companyMode = associate.hasCompany
                ? (normalizedCompanyMode === "new" ? "new" : "existing")
                : "none";
            const resolvedShare = trackedShareToken ? await AssociateReferralShareService.validateForRegistration(trackedShareToken, referralCode) : null;
            const resolvedReferral = await AssociateReferralService.resolveCode(resolvedShare?.company.referralCode || referralCode);
            if (resolvedReferral.type === "invalid") {
                return res.status(400).json({ success: false, message: "Invalid referral code." });
            }
            if (associate.companyMode === "existing" && resolvedReferral.type === "associate_company") {
                return res.status(400).json({
                    success: false,
                    message: "Associate referral codes can only be applied while registering a new company."
                });
            }
            if (referralInvitationToken) {
                if (associate.companyMode !== "new" || resolvedReferral.type !== "associate_company") {
                    return res.status(400).json({ success: false, message: "Referral invitations can only be used while registering a new company." });
                }
                await AssociateReferralService.validateInvitation(referralInvitationToken, resolvedReferral.companyId);
            }
            if (!associate.hasCompany) {
                associate.associateCompany = null;
            }

            if (associate.hasCompany && associate.companyMode === "existing") {
                if (!associateCompanyId) {
                    return res.status(400).json({ success: false, message: "Please select an existing company." });
                }
                associate.associateCompany = associateCompanyId;
            }

            if (associate.hasCompany && associate.companyMode === "new") {
                const companyName = String(company?.name || "").trim();
                const companyEmail = String(company?.email || "").trim().toLowerCase();
                if (!companyName || !companyEmail) {
                    return res.status(400).json({ success: false, message: "Company name and email are required." });
                }
                const companyPhone = normalizePhoneInput({
                    rawPhone: company?.phone,
                    rawCountryCode: company?.phoneCountryCode,
                    rawNational: company?.phoneNational,
                });
                const companySecondary = normalizePhoneInput({
                    rawPhone: company?.phoneSecondary || company?.phone,
                    rawCountryCode: company?.phoneSecondaryCountryCode || companyPhone.countryCode,
                    rawNational: company?.phoneSecondaryNational,
                    fallbackCountryCode: companyPhone.countryCode,
                });
                if (!companyPhone.e164) {
                    return res.status(400).json({ success: false, message: "Valid company phone is required." });
                }
                if (isRepeatedDigitPhone(companyPhone.national)) {
                    return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
                }
                const hasCompanySecondaryPhone = Boolean(company?.phoneSecondary || company?.phoneSecondaryNational);
                if (hasCompanySecondaryPhone && isRepeatedDigitPhone(companySecondary.national)) {
                    return res.status(400).json({ success: false, message: REPEATED_PHONE_ERROR });
                }
                const providedFunctionIds = Array.isArray(company?.providedFunctionIds) ? company.providedFunctionIds : [];
                const soughtFunctionIds = Array.isArray(company?.soughtFunctionIds) ? company.soughtFunctionIds : [];
                const providedFunctionPriorities = Array.isArray(company?.providedFunctionPriorities) ? company.providedFunctionPriorities : [];
                const soughtFunctionPriorities = Array.isArray(company?.soughtFunctionPriorities) ? company.soughtFunctionPriorities : [];
                if (!providedFunctionIds.length || !soughtFunctionIds.length || providedFunctionIds.length > 6 || soughtFunctionIds.length > 6) {
                    return res.status(400).json({ success: false, message: "Select 1 to 6 provided and sought capabilities." });
                }
                const companyGeoType = String(company?.geoType || "INDIAN").toUpperCase() === "INTERNATIONAL" ? "INTERNATIONAL" : "INDIAN";
                const companyGstin = companyGeoType === "INDIAN" ? normalizeCompanyIdentifier(company?.gstin) : "";
                const companyIecCode = companyGeoType === "INDIAN" ? normalizeCompanyIdentifier(company?.iecCode) : "";
                const companyCin = companyGeoType === "INDIAN" ? normalizeCompanyIdentifier(company?.cin) : "";
                if (companyGstin && (!GST_REGEX.test(companyGstin) || !hasValidGstinChecksum(companyGstin))) {
                    return res.status(400).json({ success: false, message: "Invalid GST number format." });
                }
                if (companyIecCode && !IEC_REGEX.test(companyIecCode)) {
                    return res.status(400).json({ success: false, message: "Invalid IEC code format." });
                }
                if (companyCin && !CIN_REGEX.test(companyCin)) {
                    return res.status(400).json({ success: false, message: "Invalid CIN format." });
                }
                const gstVerification = companyGeoType === "INDIAN"
                    ? await resolveGstVerification(company, companyGstin)
                    : { gstVerificationStatus: "UNVERIFIED" };
                const existingCompany = await AssociateCompanyModel.findOne({ email: companyEmail }).select("_id").lean();
                if (existingCompany) {
                    if (resolvedReferral.type === "associate_company") {
                        return res.status(400).json({
                            success: false,
                            message: "This company already exists and cannot be assigned a new associate referrer."
                        });
                    }
                    associate.associateCompany = existingCompany._id;
                } else {
                    const createdCompany = await AssociateCompanyModel.create({
                        name: (gstVerification as any).name || companyName,
                        email: companyEmail,
                        phone: companyPhone.e164,
                        phoneCountryCode: companyPhone.countryCode,
                        phoneNational: companyPhone.national,
                        phoneSecondary: companySecondary.e164 || companyPhone.e164,
                        phoneSecondaryCountryCode: companySecondary.countryCode || companyPhone.countryCode,
                        phoneSecondaryNational: companySecondary.national || companyPhone.national,
                        geoType: companyGeoType,
                        country: company?.country || null,
                        state: company?.state || null,
                        district: company?.district || null,
                        division: company?.division || null,
                        pincodeEntry: company?.pincodeEntry || null,
                        gstin: companyGstin || undefined,
                        iecCode: companyIecCode || undefined,
                        cin: companyCin || undefined,
                        legalRegistrationNumber: company?.legalRegistrationNumber || undefined,
                        legalComplianceInfo: company?.legalComplianceInfo || undefined,
                        providedCapabilities: [],
                        soughtCapabilities: [],
                        assignedOperator: resolvedReferral.type === "operator" ? resolvedReferral.operatorId : null,
                        supervisor: associate._id,
                        address: (gstVerification as any).address || company?.address || "",
                        ...gstVerification,
                        referralCode: await AssociateReferralService.generateCompanyReferralCode(),
                        ...(resolvedReferral.type === "associate_company" ? {
                            referredByCompanyId: resolvedReferral.companyId,
                            referralCodeUsed: resolvedReferral.code,
                            referralCapturedAt: new Date(),
                            ...(resolvedShare ? { referralShareId: resolvedShare.share._id } : {}),
                        } : {}),
                    });
                    if (referralInvitationToken && resolvedReferral.type === "associate_company") {
                        await AssociateReferralService.claimInvitation(referralInvitationToken, resolvedReferral.companyId, createdCompany._id);
                    }
                    if (trackedShareToken && resolvedShare) await AssociateReferralShareService.recordSignup(trackedShareToken, createdCompany._id);
                    associate.associateCompany = createdCompany._id;
                    createdCompanyNotice = {
                        id: String(createdCompany._id),
                        name: String(createdCompany.name || companyName),
                        email: String(createdCompany.email || companyEmail),
                    };
                    await syncCompanyFunctions({ companyId: createdCompany._id, selectedFunctionIds: providedFunctionIds, selectedFunctionPriorities: providedFunctionPriorities, kind: "provided" });
                    await syncCompanyFunctions({ companyId: createdCompany._id, selectedFunctionIds: soughtFunctionIds, selectedFunctionPriorities: soughtFunctionPriorities, kind: "sought" });
                }
            }

            associate.onboardingComplete = true;
            (associate as any).approvalRequestedAt = new Date();
            await associate.save();

            if (createdCompanyNotice) {
                try {
                    await sendCompanyRegistrationNoticeEmail({
                        toEmail: createdCompanyNotice.email,
                        companyId: createdCompanyNotice.id,
                        companyName: createdCompanyNotice.name,
                        associateName: String(associate.name || name),
                        associateEmail: String(associate.email || email),
                        supportEmail: "info@support.obaol.com",
                    });
                } catch (err: any) {
                    const warning = `Failed to send company registration notice to ${createdCompanyNotice.email}: ${err?.message || "unknown error"}`;
                    notificationWarnings.push(warning);
                    logger.warn("Company registration notice failed", {
                        companyId: createdCompanyNotice.id,
                        error: err?.message || String(err),
                    });
                }
            }

            return res.status(200).json({
                success: true,
                message: "Onboarding completed.",
                referralType: resolvedReferral.type === "none" ? null : resolvedReferral.type,
                ...(notificationWarnings.length ? { notificationWarnings } : {}),
            });
        }

        if (roleLower === "operator") {
            const operator = await OperatorModel.findById(userId);
            if (!operator) {
                return res.status(404).json({ success: false, message: "Operator not found." });
            }
            const {
                name,
                email,
                phone,
                phoneCountryCode,
                phoneNational,
                address,
                geoType,
                country,
                state,
                district,
                languageKnown,
                workingHours,
                joiningDate,
                password,
            } = req.body || {};

            if (!name || !email || !phone || !address) {
                return res.status(400).json({ success: false, message: "Name, email, phone, and address are required." });
            }
            const verifiedEmail = await hasVerifiedOnboardingEmail(operator, "Operator", email);
            if (!verifiedEmail.ok) {
                return res.status(400).json({ success: false, message: verifiedEmail.message });
            }
            const locationGeoType = String(geoType || "INDIAN").toUpperCase() === "INTERNATIONAL" ? "INTERNATIONAL" : "INDIAN";
            if (locationGeoType === "INDIAN" && (!state || !district)) {
                return res.status(400).json({ success: false, message: "State and district are required for Indian operators." });
            }
            if (locationGeoType === "INTERNATIONAL" && !String(country || "").trim()) {
                return res.status(400).json({ success: false, message: "Country is required for international operators." });
            }
            let resolvedCountryId: any = null;
            if (locationGeoType === "INTERNATIONAL") {
                const countryExists = await resolveCountry(country);
                if (!countryExists) {
                    return res.status(400).json({ success: false, message: "Invalid country. Please choose a valid country." });
                }
                resolvedCountryId = countryExists._id;
            }

            if (String(operator.authProvider || "LOCAL").toUpperCase() !== "GOOGLE") {
                if (!password) {
                    return res.status(400).json({ success: false, message: "Password is required." });
                }
                (operator as any).password = String(password);
            }

            const normalizedPrimary = normalizePhoneInput({
                rawPhone: phone,
                rawCountryCode: phoneCountryCode,
                rawNational: phoneNational,
            });

            operator.name = String(name).trim();
            operator.email = String(email).trim().toLowerCase();
            operator.phone = normalizedPrimary.e164;
            operator.phoneCountryCode = normalizedPrimary.countryCode;
            operator.phoneNational = normalizedPrimary.national;
            operator.address = String(address).trim();
            (operator as any).geoType = locationGeoType;
            (operator as any).country = locationGeoType === "INTERNATIONAL" ? resolvedCountryId : null;
            operator.state = locationGeoType === "INDIAN" ? (state || null) : null;
            operator.district = locationGeoType === "INDIAN" ? (district || null) : null;
            operator.languageKnown = Array.isArray(languageKnown) ? languageKnown : [];
            operator.workingHours = Array.isArray(workingHours) ? workingHours : [];
            operator.joiningDate = joiningDate ? new Date(joiningDate) : operator.joiningDate;
            operator.onboardingComplete = true;
            (operator as any).approvalRequestedAt = new Date();
            await operator.save();

            return res.status(200).json({ success: true, message: "Onboarding completed." });
        }

        return res.status(400).json({ success: false, message: "Unsupported role." });
    } catch (error: any) {
        return sendNormalizedAuthError(res, error, "Onboarding failed. Please check the details and try again.");
    }
};

/**
 * Register Page Bootstrap Data
 * GET /auth/register/options
 */
export const getRegisterOptions = async (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store, max-age=0");
    try {
        const allowedCompanyFunctionSlugs = new Set<string>(SELECTABLE_COMPANY_FUNCTION_SLUGS);
        const [
            designationsRes,
            statesRes,
            districtsRes,
            divisionsRes,
            countriesRes,
            companyFunctionsRes,
            companySubFunctionsRes,
        ] = await Promise.allSettled([
            DesignationModel.find({ isDeleted: { $ne: true } }).select("_id name").sort({ name: 1 }).lean(),
            StateModel.find({ isDeleted: { $ne: true } }).select("_id name code").sort({ name: 1 }).lean(),
            DistrictModel.find({ isDeleted: { $ne: true } }).select("_id name state").sort({ name: 1 }).lean(),
            DivisionModel.find({ isDeleted: { $ne: true } }).select("_id name district").sort({ name: 1 }).lean(),
            CountryModel.find({ isDeleted: { $ne: true } }).select("_id name code").sort({ name: 1 }).lean(),
            CompanyFunctionModel.find({ isActive: true }).select("_id name slug description availableIn orderIndex").sort({ orderIndex: 1, name: 1 }).lean(),
            CompanySubFunctionModel.find({ isActive: true }).select("_id functionId name slug description orderIndex").sort({ orderIndex: 1, name: 1 }).lean(),
        ]);

        const designations = designationsRes.status === "fulfilled" ? designationsRes.value : [];
        const states = statesRes.status === "fulfilled" ? statesRes.value : [];
        const districts = districtsRes.status === "fulfilled" ? districtsRes.value : [];
        const divisions = divisionsRes.status === "fulfilled" ? divisionsRes.value : [];
        const countries = countriesRes.status === "fulfilled" ? countriesRes.value : [];
        const returnedFunctions = companyFunctionsRes.status === "fulfilled"
            ? companyFunctionsRes.value.filter((fn: any) => allowedCompanyFunctionSlugs.has(String(fn?.slug || "").trim()))
            : [];
        const functionBySlug = new Map(returnedFunctions.map((fn: any) => [String(fn?.slug || "").trim(), fn]));
        const companyFunctions = SELECTABLE_COMPANY_FUNCTION_SLUGS
            .map((slug) => functionBySlug.get(slug))
            .filter(Boolean);
        const returnedFunctionSlugs = new Set(companyFunctions.map((fn: any) => String(fn?.slug || "").trim()));
        const missingCompanyFunctionSlugs = [...allowedCompanyFunctionSlugs].filter((slug) => !returnedFunctionSlugs.has(slug));
        if (companyFunctionsRes.status === "fulfilled" && missingCompanyFunctionSlugs.length) {
            return res.status(503).json({
                success: false,
                message: "Company capabilities are being configured. Please retry shortly.",
                code: "COMPANY_FUNCTION_TAXONOMY_INCOMPLETE",
                missingCompanyFunctionSlugs,
                taxonomy: { version: COMPANY_FUNCTION_TAXONOMY_VERSION, expectedCount: SELECTABLE_COMPANY_FUNCTION_SLUGS.length },
            });
        }
        const selectableIds = new Set(companyFunctions.map((fn: any) => String(fn._id)));
        const companySubFunctions = companySubFunctionsRes.status === "fulfilled"
            ? companySubFunctionsRes.value.filter((row) => selectableIds.has(String(row.functionId)))
            : [];
        const failedKeys = [
            designationsRes.status !== "fulfilled" ? "designations" : null,
            statesRes.status !== "fulfilled" ? "states" : null,
            districtsRes.status !== "fulfilled" ? "districts" : null,
            divisionsRes.status !== "fulfilled" ? "divisions" : null,
            countriesRes.status !== "fulfilled" ? "countries" : null,
            companyFunctionsRes.status !== "fulfilled" ? "companyFunctions" : null,
            companySubFunctionsRes.status !== "fulfilled" ? "companySubFunctions" : null,
        ].filter(Boolean);

        res.json({
            success: true,
            data: {
                designations,
                states,
                districts,
                divisions,
                pincodeEntries: [], // Pincodes are now fetched dynamically
                countries,
                companyFunctions,
                companySubFunctions,
            },
            meta: {
                partial: failedKeys.length > 0,
                failedKeys,
                companyFunctionTaxonomy: {
                    version: COMPANY_FUNCTION_TAXONOMY_VERSION,
                    expectedCount: SELECTABLE_COMPANY_FUNCTION_SLUGS.length,
                    returnedCount: companyFunctions.length,
                },
            },
        });
    } catch (error: any) {
        res.status(200).json({
            success: true,
            data: {
                designations: [],
                states: [],
                districts: [],
                divisions: [],
                pincodeEntries: [],
                countries: [],
                companyFunctions: [],
                companySubFunctions: [],
            },
            meta: {
                partial: true,
                failedKeys: ["designations", "states", "districts", "divisions", "countries", "companyFunctions", "companySubFunctions"],
                error: error?.message || "Failed to load registration options.",
            },
        });
    }
};

/**
 * Operator Registration Options
 * GET /auth/operator/register/options
 */
export const getOperatorRegisterOptions = async (_req: Request, res: Response) => {
    try {
        const [jobRolesRes, jobTypesRes, languagesRes, statesRes, districtsRes, countriesRes] = await Promise.allSettled([
            JobRoleModel.find({ isDeleted: { $ne: true } }).select("_id name").sort({ name: 1 }).lean(),
            JobTypeModel.find({ isDeleted: { $ne: true } }).select("_id name").sort({ name: 1 }).lean(),
            LanguageModel.find({ isDeleted: { $ne: true } }).select("_id name").sort({ name: 1 }).lean(),
            StateModel.find({ isDeleted: { $ne: true } }).select("_id name code").sort({ name: 1 }).lean(),
            DistrictModel.find({ isDeleted: { $ne: true } }).select("_id name state").sort({ name: 1 }).lean(),
            CountryModel.find({ isDeleted: { $ne: true } }).select("_id name code").sort({ name: 1 }).lean(),
        ]);

        res.json({
            success: true,
            data: {
                jobRoles: jobRolesRes.status === "fulfilled" ? jobRolesRes.value : [],
                jobTypes: jobTypesRes.status === "fulfilled" ? jobTypesRes.value : [],
                languages: languagesRes.status === "fulfilled" ? languagesRes.value : [],
                states: statesRes.status === "fulfilled" ? statesRes.value : [],
                districts: districtsRes.status === "fulfilled" ? districtsRes.value : [],
                countries: countriesRes.status === "fulfilled" ? countriesRes.value : [],
            },
        });
    } catch (error: any) {
        res.status(200).json({
            success: true,
            data: { jobRoles: [], jobTypes: [], languages: [], states: [], districts: [], countries: [] },
            meta: { partial: true, error: error?.message || "Failed to load operator registration options." },
        });
    }
};

/**
 * Register Operator
 * POST /auth/operator/register
 */
export const registerOperator = async (req: Request, res: Response) => {
    try {
        const {
            name,
            email,
            phone,
            phoneCountryCode,
            phoneNational,
            password,
            address,
            geoType,
            country,
            state,
            district,
            jobRole,
            jobType,
            languageKnown,
            referralCode,
            joiningDate,
        } = req.body;

        if (!name || !email || !phone || !password || !address) {
            return res.status(400).json({ success: false, message: "Name, email, phone, password, and address are required." });
        }
        const locationGeoType = String(geoType || "INDIAN").toUpperCase() === "INTERNATIONAL" ? "INTERNATIONAL" : "INDIAN";
        if (locationGeoType === "INDIAN" && (!state || !district)) {
            return res.status(400).json({ success: false, message: "State and district are required for Indian operators." });
        }
        if (locationGeoType === "INTERNATIONAL" && !String(country || "").trim()) {
            return res.status(400).json({ success: false, message: "Country is required for international operators." });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ success: false, message: "Invalid email format." });
        }
        if (password.length < 8 || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 8 characters, include one uppercase letter and one number.",
            });
        }

        const trimmedEmail = String(email || "").trim().toLowerCase();
        const normalizedPrimary = normalizePhoneInput({
            rawPhone: typeof phone === "object" ? phone?.value || phone?.e164 || "" : phone,
            rawCountryCode: typeof phone === "object" ? phone?.countryCode : phoneCountryCode,
            rawNational: typeof phone === "object" ? phone?.national : phoneNational,
        });

        if (!normalizedPrimary.e164) {
            return res.status(400).json({ success: false, message: "Valid phone number is required." });
        }
        let resolvedCountryId: any = null;
        if (locationGeoType === "INTERNATIONAL") {
            const countryExists = await resolveCountry(country);
            if (!countryExists) {
                return res.status(400).json({ success: false, message: "Invalid country. Please choose a valid country." });
            }
            resolvedCountryId = countryExists._id;
        }

        const [existingAssociate, existingAdmin, existingOperator] = await Promise.all([
            AgentModel.findOne({ email: trimmedEmail }).select("_id registrationStatus reviewNotes"),
            AdminModel.findOne({ email: trimmedEmail }).select("_id"),
            OperatorModel.findOne({ email: trimmedEmail }).select("_id registrationStatus reviewNotes"),
        ]);
        if (String((existingAssociate as any)?.registrationStatus || "").toUpperCase() === "REJECTED") {
            return sendRejectedAccountResponse(res, existingAssociate);
        }
        if (String((existingOperator as any)?.registrationStatus || "").toUpperCase() === "REJECTED") {
            return sendRejectedAccountResponse(res, existingOperator);
        }
        if (existingAssociate || existingAdmin || existingOperator) {
            return res.status(400).json({ success: false, message: "Registration failed. This email is already registered." });
        }

        const parsedWorkingHours = Array.isArray(req.body?.workingHours) ? req.body.workingHours : [];

        const normalizedReferral = String(referralCode || "").trim().toUpperCase();
        let mentorOperatorId: mongoose.Types.ObjectId | null = null;
        if (normalizedReferral) {
            const refOperator = await OperatorModel.findOne({
                referralCode: normalizedReferral,
                isDeleted: { $ne: true },
            }).select("_id");
            if (!refOperator) {
                return res.status(400).json({ success: false, message: "Invalid referral code." });
            }
            mentorOperatorId = refOperator._id as mongoose.Types.ObjectId;
        }

        const operator = await OperatorModel.create({
            name: String(name || "").trim(),
            email: trimmedEmail,
            phone: normalizedPrimary.e164,
            phoneCountryCode: normalizedPrimary.countryCode,
            phoneNational: normalizedPrimary.national,
            password,
            address: String(address || "").trim(),
            geoType: locationGeoType,
            country: locationGeoType === "INTERNATIONAL" ? resolvedCountryId : null,
            state: locationGeoType === "INDIAN" ? state : null,
            district: locationGeoType === "INDIAN" ? district : null,
            ...(jobRole ? { jobRole } : {}),
            ...(jobType ? { jobType } : {}),
            languageKnown: Array.isArray(languageKnown) ? languageKnown : [],
            joiningDate: joiningDate ? new Date(joiningDate) : new Date(),
            workingHours: parsedWorkingHours,
            authProvider: String(req.body?.authProvider || "LOCAL").toUpperCase() === "GOOGLE" ? "GOOGLE" : "LOCAL",
            googleSub: req.body?.googleSub || null,
            googleEmailVerified: Boolean(req.body?.googleEmailVerified),
            isActive: false,
            registrationStatus: "PENDING_REVIEW",
            registrationSource: "SELF_REGISTERED",
            role: mentorOperatorId ? "team" : "operator",
            mentorOperator: mentorOperatorId,
        });

        const adminRecipientMap = new Map<string, "Admin">();
        await notificationService.addAdmins(adminRecipientMap);
        await notificationService.createNotifications({
            recipientMap: adminRecipientMap,
            createdByUserId: String(operator._id),
            type: NotificationTypes.APPROVAL_REQUESTED,
            title: "New operator registration",
            message: `${operator.name} submitted an operator registration for approval.`,
            entityType: NotificationEntityTypes.APPROVAL,
            entityId: operator._id,
            route: "/dashboard/approvals",
            priority: "medium",
            payload: { approvalType: "operator" },
        });

        res.locals.createdUserId = operator._id;
        return res.json({
            success: true,
            message: "Registration submitted for approval.",
            data: { id: operator._id },
        });
    } catch (error: any) {
        return sendNormalizedAuthError(res, error, "Registration failed. Please try again later.");
    }
};

/**
 * Public Registration Companies
 * GET /auth/register/companies
 */
export const getRegisterCompanies = async (req: Request, res: Response) => {
    try {
        const query = String(req.query?.q || "").trim();
        if (query.length < 3) {
            return res.json({ success: true, data: [] });
        }
        const existingCompanies = await AssociateCompanyModel.find({
            name: new RegExp(escapeRegex(query), "i"),
            isDeleted: { $ne: true },
        })
            .select("_id name providedCapabilities soughtCapabilities")
            .sort({ name: 1 })
            .limit(20)
            .lean();

        res.json({ success: true, data: existingCompanies });
    } catch (error: any) {
        res.status(200).json({ success: true, data: [], meta: { partial: true, error: error?.message || "Failed to load companies." } });
    }
};

/**
 * Public Registration Designations
 * GET /auth/register/designations
 */
export const getRegisterDesignations = async (_req: Request, res: Response) => {
    try {
        const designations = await DesignationModel.find({ isDeleted: { $ne: true } })
            .select("_id name")
            .sort({ name: 1 })
            .lean();

        res.json({ success: true, data: designations });
    } catch (error: any) {
        res.status(200).json({ success: true, data: [], meta: { partial: true, error: error?.message || "Failed to load designations." } });
    }
};

/**
 * Public Registration Countries
 * GET /auth/register/countries
 */
/**
 * Public Registration Pincodes for a division
 * GET /auth/register/pincodes?divisionId=...
 */
export const getRegisterPincodes = async (req: Request, res: Response) => {
    try {
        const divisionId = String(req.query.divisionId || "").trim();
        if (!divisionId || !mongoose.Types.ObjectId.isValid(divisionId)) {
            return res.status(400).json({ success: false, message: "Valid divisionId is required." });
        }

        const pincodes = await PincodeEntryModel.find({
            division: divisionId,
            isDeleted: { $ne: true }
        })
            .select("_id pincode officename")
            .sort({ pincode: 1, officename: 1 })
            .lean();

        res.json({ success: true, data: pincodes });
    } catch (error: any) {
        res.status(500).json({ success: false, message: error?.message || "Failed to load pincodes." });
    }
};

export const getRegisterCountries = async (_req: Request, res: Response) => {
    try {
        const countries = await CountryModel.find({ isDeleted: { $ne: true } })
            .select("_id name code")
            .sort({ name: 1 })
            .lean();

        res.json({ success: true, data: countries });
    } catch (error: any) {
        res.status(200).json({ success: true, data: [], meta: { partial: true, error: error?.message || "Failed to load countries." } });
    }
};

export const getCompanyInterestsStatus = async (req: Request, res: Response) => {
    try {
        const roleLower = String(req.user?.role || "").toLowerCase();
        const userId = String(req.user?.id || "");
        const requestedCompanyId = String(req.query.associateCompanyId || "").trim();
        let associateCompanyId = "";

        if (roleLower === "admin" && requestedCompanyId && mongoose.Types.ObjectId.isValid(requestedCompanyId)) {
            associateCompanyId = requestedCompanyId;
        } else if (roleLower === "associate") {
            const associate = await AgentModel.findById(userId).select("associateCompany").lean();
            associateCompanyId = String((associate as any)?.associateCompany || "");
        } else if (roleLower === "operator" || roleLower === "team") {
            if (requestedCompanyId) {
                if (!mongoose.Types.ObjectId.isValid(requestedCompanyId)) {
                    return res.status(400).json({ success: false, message: "Valid associateCompanyId is required for operator request." });
                }
                const requestedCompany = await AssociateCompanyModel.findById(requestedCompanyId).select("_id assignedOperator").lean();
                if (!requestedCompany) {
                    return res.status(404).json({ success: false, message: "Associate company not found." });
                }
                if (String((requestedCompany as any)?.assignedOperator || "") !== userId) {
                    return res.status(403).json({ success: false, message: "You can only access interests for your assigned companies." });
                }
                associateCompanyId = requestedCompanyId;
            } else {
                const companies = await AssociateCompanyModel.find({ assignedOperator: userId }).select("_id").limit(2).lean();
                if (companies.length === 1) associateCompanyId = String(companies[0]._id);
            }
        }

        if (!associateCompanyId || !mongoose.Types.ObjectId.isValid(associateCompanyId)) {
            return res.json({
                success: true,
                data: {
                    associateCompanyId: null,
                    companyCapabilitiesConfigured: false,
                    providedCapabilities: [],
                    soughtCapabilities: [],
                },
            });
        }

        const company = await AssociateCompanyModel.findById(associateCompanyId)
            .select("providedCapabilities soughtCapabilities providedCapabilityPriorities soughtCapabilityPriorities updatedAt")
            .lean();
        const providedSlugs = normalizeSelectableCompanyFunctionSlugs(company?.providedCapabilities);
        const soughtSlugs = normalizeSelectableCompanyFunctionSlugs(company?.soughtCapabilities, "sought");
        const functions = await CompanyFunctionModel.find({
            isActive: true,
            slug: { $in: SELECTABLE_COMPANY_FUNCTION_SLUGS },
        }).select("_id name slug description orderIndex").sort({ orderIndex: 1, name: 1 }).lean();
        const selectedFunctions = functions.filter((row: any) => soughtSlugs.includes(String(row.slug)));
        const selectedIds = selectedFunctions.map((row: any) => String(row._id));
        const priorityIds = (Array.isArray((company as any)?.soughtCapabilityPriorities)
            ? (company as any).soughtCapabilityPriorities
            : []).map((id: any) => String(id)).filter((id: string) => selectedIds.includes(id)).slice(0, 3);
        const providedFunctions = functions.filter((row: any) => providedSlugs.includes(String(row.slug)));
        const providedIds = providedFunctions.map((row: any) => String(row._id));
        const providedPriorityIds = (Array.isArray((company as any)?.providedCapabilityPriorities)
            ? (company as any).providedCapabilityPriorities
            : []).map((id: any) => String(id)).filter((id: string) => providedIds.includes(id)).slice(0, 3);
        return res.json({
            success: true,
            data: {
                associateCompanyId,
                companyCapabilitiesConfigured: Boolean(providedIds.length && selectedIds.length),
                providedCapabilities: providedSlugs,
                soughtCapabilities: soughtSlugs,
                approvedCompanyFunctionIds: selectedIds,
                approvedCompanyFunctionPriorities: priorityIds,
                providedFunctionIds: providedIds,
                soughtFunctionIds: selectedIds,
                providedFunctionPriorities: providedPriorityIds,
                soughtFunctionPriorities: priorityIds,
                companyFunctions: selectedFunctions,
                updatedAt: (company as any)?.updatedAt || null,
            },
        });
    } catch (error: any) {
        return res.status(500).json({ success: false, message: error?.message || "Failed to fetch company interests status." });
    }
};

export const upsertCompanyInterests = async (req: Request, res: Response) => {
    try {
        const roleLower = String(req.user?.role || "").toLowerCase();
        const userId = String(req.user?.id || "");
        const requestedCompanyId = String(req.body?.associateCompanyId || "").trim();
        let associateCompanyId = "";

        if (roleLower === "admin") {
            if (!requestedCompanyId || !mongoose.Types.ObjectId.isValid(requestedCompanyId)) {
                return res.status(400).json({ success: false, message: "associateCompanyId is required for admin update." });
            }
            associateCompanyId = requestedCompanyId;
        } else if (roleLower === "associate") {
            const associate = await AgentModel.findById(userId).select("associateCompany").lean();
            associateCompanyId = String((associate as any)?.associateCompany || "");
        } else if (roleLower === "operator" || roleLower === "team") {
            if (!requestedCompanyId || !mongoose.Types.ObjectId.isValid(requestedCompanyId)) {
                return res.status(400).json({
                    success: false,
                    message: "associateCompanyId is required for operator update.",
                });
            }
            const requestedCompany = await AssociateCompanyModel.findById(requestedCompanyId).select("_id assignedOperator").lean();
            if (!requestedCompany) {
                return res.status(404).json({ success: false, message: "Associate company not found." });
            }
            if (String((requestedCompany as any)?.assignedOperator || "") !== userId) {
                return res.status(403).json({ success: false, message: "You can only update interests for your assigned companies." });
            }
            associateCompanyId = requestedCompanyId;
        } else {
            return res.status(403).json({ success: false, message: "Not allowed to update company interests." });
        }

        if (!associateCompanyId || !mongoose.Types.ObjectId.isValid(associateCompanyId)) {
            return res.status(400).json({ success: false, message: "Associate company context not found." });
        }

        const company = await AssociateCompanyModel.findById(associateCompanyId).select("_id");
        if (!company) {
            return res.status(404).json({ success: false, message: "Associate company not found." });
        }

        const pendingCapabilityRequest = await CompanyCapabilityChangeRequestModel.findOne({
            companyId: associateCompanyId,
            status: "PENDING_REVIEW",
            isDeleted: false,
        }).select("_id createdAt").sort({ createdAt: -1 }).lean();
        const latestCapabilityDecision = pendingCapabilityRequest
            ? await CompanyCapabilityChangeRequestModel.findOne({
                companyId: associateCompanyId,
                status: { $in: ["APPROVED", "REJECTED"] },
                isDeleted: false,
            }).select("reviewedAt reviewedBy createdAt").sort({ reviewedAt: -1, createdAt: -1 }).lean()
            : null;
        const latestDecisionAt = latestCapabilityDecision
            ? new Date((latestCapabilityDecision as any).reviewedAt || (latestCapabilityDecision as any).createdAt)
            : null;
        const pendingCreatedAt = pendingCapabilityRequest ? new Date((pendingCapabilityRequest as any).createdAt) : null;
        const hasActivePendingRequest = Boolean(pendingCapabilityRequest && (
            !latestDecisionAt
            || Number.isNaN(latestDecisionAt.getTime())
            || (pendingCreatedAt && pendingCreatedAt > latestDecisionAt)
        ));
        if (hasActivePendingRequest) {
            return res.status(409).json({
                success: false,
                code: "CAPABILITY_REQUEST_PENDING",
                message: "Resolve the pending company capability request before editing active capabilities.",
                pendingRequestId: String(pendingCapabilityRequest?._id || ""),
            });
        }
        if (pendingCapabilityRequest && latestDecisionAt) {
            await CompanyCapabilityChangeRequestModel.updateMany({
                companyId: associateCompanyId,
                status: "PENDING_REVIEW",
                isDeleted: false,
                createdAt: { $lte: latestDecisionAt },
            }, { $set: {
                status: "REJECTED",
                reviewNotes: "Superseded by a newer completed capability decision.",
                reviewedBy: (latestCapabilityDecision as any)?.reviewedBy || null,
                reviewedAt: latestDecisionAt,
            } });
        }

        const providedFunctionIds = Array.isArray(req.body?.providedFunctionIds) ? req.body.providedFunctionIds : [];
        const soughtFunctionIds = Array.isArray(req.body?.soughtFunctionIds) ? req.body.soughtFunctionIds : [];
        if (providedFunctionIds.length || soughtFunctionIds.length) {
            if (roleLower === "associate") {
                return res.status(403).json({ success: false, message: "Submit a company capability change request for admin approval." });
            }
            if (!providedFunctionIds.length || !soughtFunctionIds.length) {
                return res.status(400).json({ success: false, message: "Provided and sought capabilities are both required." });
            }
            await syncCompanyFunctions({
                companyId: associateCompanyId,
                selectedFunctionIds: providedFunctionIds,
                selectedFunctionPriorities: req.body?.providedFunctionPriorities,
                kind: "provided",
            });
            await syncCompanyFunctions({
                companyId: associateCompanyId,
                selectedFunctionIds: soughtFunctionIds,
                selectedFunctionPriorities: req.body?.soughtFunctionPriorities,
                kind: "sought",
            });
        } else {
            const interests = normalizeCompanyInterests(req.body?.interests);
            if (!interests.length) {
                return res.status(400).json({ success: false, message: "At least one sought capability is required." });
            }
            await syncCompanyInterests({
                associateCompanyId,
                interests,
                updatedBy: userId,
                updatedByRole: req.user?.role || undefined,
            });
        }
        const updatedCompany = await AssociateCompanyModel.findById(associateCompanyId)
            .select("providedCapabilities soughtCapabilities providedCapabilityPriorities soughtCapabilityPriorities")
            .lean();

        return res.json({
            success: true,
            data: {
                associateCompanyId,
                companyCapabilitiesConfigured: true,
                providedCapabilities: (updatedCompany as any)?.providedCapabilities || [],
                soughtCapabilities: (updatedCompany as any)?.soughtCapabilities || [],
                providedCapabilityPriorities: (updatedCompany as any)?.providedCapabilityPriorities || [],
                soughtCapabilityPriorities: (updatedCompany as any)?.soughtCapabilityPriorities || [],
                allowedInterests: COMPANY_INTERESTS,
            },
        });
    } catch (error: any) {
        return res.status(500).json({ success: false, message: error?.message || "Failed to update company interests." });
    }
};
