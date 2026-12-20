
import hashlib
import secrets
import re
from datetime import datetime

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from loguru import logger
from backend.models.user_models import OperationLog, User, UserRole
from backend.utils.time_utils import utcnow

#: 首次启动自动创建的管理员口令。它是公开可见的（写在源码和 README 里），
#: 所以创建后必须置 must_change_password，登录第一件事就是改掉（批次 24）。
DEFAULT_ADMIN_PASSWORD = "Admin@123456"

#: 迁移时用来识别「还在用初始口令」的账号。只认这些；用户自己设的密码不会被误标。
KNOWN_DEFAULT_PASSWORDS = (DEFAULT_ADMIN_PASSWORD,)


# 保留 salt:hash 外层格式。新摘要自带算法和迭代次数，旧摘要只在验证成功时升级。
PBKDF2_ITERATIONS = 600_000


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${digest.hex()}", salt


def verify_password(password: str, stored_hash: str, salt: str) -> bool:
    if not salt or not stored_hash:
        return False
    if re.fullmatch(r"[0-9a-f]{64}", stored_hash):
        digest = hashlib.sha256((salt + password).encode()).hexdigest()
        return secrets.compare_digest(digest, stored_hash)
    match = re.fullmatch(r"pbkdf2_sha256\$(\d{1,7})\$([0-9a-f]{64})", stored_hash)
    if not match or not 1 <= int(match[1]) <= 5_000_000:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), int(match[1]))
    return secrets.compare_digest(digest.hex(), match[2])


def _password_classes(password: str) -> int:
    return sum(bool(re.search(pattern, password)) for pattern in (r"[a-z]", r"[A-Z]", r"\d", r"[^\w\s]|_"))


def validate_password_strength(password: str, *, legacy_change: bool = False) -> list[str]:
    errors = []
    if len(password) < 8:
        errors.append("密码长度至少8位")
    classes = _password_classes(password)
    # 旧版两类口令只能迁移到至少 10 位的两类口令，强口令不能走此兼容分支。
    if classes < 3 and not (legacy_change and len(password) >= 10 and classes >= 2):
        errors.append("密码需包含大写字母、小写字母、数字、特殊字符中至少3种")
    if any(c.isspace() for c in password):
        errors.append("密码不能包含空白字符")
    return errors


def validate_username(username: str) -> str:
    username = username.strip()
    if not 2 <= len(username) <= 50:
        raise ValueError("用户名长度应在2-50个字符之间")
    if not re.fullmatch(r"\w+", username):
        raise ValueError("用户名只能包含字母、数字、下划线和中文")
    return username


def _stored_password(password: str) -> str:
    digest, salt = hash_password(password)
    return f"{salt}:{digest}"


def set_password(user: User, new_password: str, *, old_password: str | None = None) -> None:
    """自助改密必须核对旧口令。管理员重置的临时密码仍须在首次登录时更换。"""
    salt, _, stored = (user.password_hash or "").partition(":")
    if old_password is not None:
        if not old_password or not verify_password(old_password, stored, salt):
            raise ValueError("旧密码不正确")
        reused = new_password == old_password
    else:
        reused = verify_password(new_password, stored, salt)
    if reused:
        raise ValueError("新密码不能与旧密码相同")
    if new_password in KNOWN_DEFAULT_PASSWORDS:
        raise ValueError("不能使用系统初始密码")
    # 管理员重置的临时口令仍会强制更换；已设三类字符的用户不可自行降级。
    legacy_change = old_password is None or _password_classes(old_password) < 3
    errors = validate_password_strength(new_password, legacy_change=legacy_change)
    if errors:
        raise ValueError("密码不符合要求：" + "，".join(errors))
    user.password_hash = _stored_password(new_password)
    user.token_version = int(user.token_version or 0) + 1


def set_active(user: User, active: bool, actor: User) -> None:
    if not active and actor.id == user.id:
        raise ValueError("不能禁用自己的管理员账号")
    if user.is_active != active:
        user.is_active = active
        user.token_version = int(user.token_version or 0) + 1


def audit_user(db: Session, actor: User, target: User, action: str, detail: str) -> None:
    """用户变更与审计同一事务，操作者和目标账号分开记录。"""
    db.add(OperationLog(user_id=actor.id, username=actor.username, action=action,
                        resource_type="user", resource_id=str(target.id), detail=detail))


def commit_user_change(db: Session) -> None:
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise ValueError("用户名已被占用或账号数据发生变化") from exc
    except Exception:
        db.rollback()
        raise


def create_user(db: Session, username: str, password: str, phone: str = None, role: str = "user",
                must_change_password: bool = False, *, actor: User | None = None) -> User:
    errors = validate_password_strength(password)
    if errors:
        raise ValueError("密码不符合要求：" + "，".join(errors))
    if password in KNOWN_DEFAULT_PASSWORDS and (role != "admin" or actor is not None):
        raise ValueError("不能使用系统初始密码")
    if role not in ("user", "admin"):
        raise ValueError("无效的账号角色")
    if phone and len(phone) > 20:
        raise ValueError("手机号不能超过20个字符")
    username = validate_username(username)
    if db.query(User.id).filter(User.username == username).first():
        raise ValueError("用户名已存在")
    user = User(username=username, password_hash=_stored_password(password), phone=phone,
                role=UserRole.ADMIN if role == "admin" else UserRole.USER,
                must_change_password=must_change_password)
    db.add(user)
    if actor is not None:
        try:
            db.flush()
        except IntegrityError as exc:
            db.rollback()
            raise ValueError("用户名已存在") from exc
        audit_user(db, actor, user, "admin_create_user", f"管理员创建用户，角色为{role}")
    commit_user_change(db)
    return user


def authenticate_user(db: Session, username: str, password: str) -> User:
    user = db.query(User).filter(User.username == username.strip(), User.is_active.is_(True)).with_for_update().first()
    if not user:
        raise ValueError("用户名或密码错误")
    salt, _, stored = (user.password_hash or "").partition(":")
    if not verify_password(password, stored, salt):
        raise ValueError("用户名或密码错误")
    if not stored.startswith("pbkdf2_sha256$") or int(stored.split("$")[1]) < PBKDF2_ITERATIONS:
        user.password_hash = _stored_password(password)
    if password in KNOWN_DEFAULT_PASSWORDS:
        user.must_change_password = True
    user.last_login_at = utcnow()
    # 提交后读取过期 ORM 实例可能获得并发改密后的版本，必须固定在校验时的身份。
    try:
        db.flush()
        db.expunge(user)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return user


def get_user_by_id(db: Session, user_id: int) -> User:
    return db.query(User).filter(User.id == user_id).first()


def get_all_users(db: Session) -> list:
    return db.query(User).order_by(User.created_at.desc()).all()


def lock_user(db: Session, user_id: int) -> User | None:
    return db.query(User).filter(User.id == user_id).populate_existing().with_for_update().first()


def change_own_password(db: Session, user: User, old_password: str, new_password: str) -> User:
    """锁住已授权账号再校验，以防两端同时发起改密。调用方设置首登状态并提交。"""
    current_version = user.token_version
    locked = lock_user(db, user.id)
    if not locked or not locked.is_active or locked.token_version != current_version:
        raise ValueError("账号状态已变化，请重新登录")
    set_password(locked, new_password, old_password=old_password)
    locked.updated_at = utcnow()
    return locked


def update_user_status(db: Session, user_id: int, is_active: bool | None, *, actor: User) -> User:
    user = lock_user(db, user_id)
    if not user:
        raise ValueError("用户不存在")
    if is_active is None:
        is_active = not user.is_active
    set_active(user, is_active, actor)
    audit_user(db, actor, user, "admin_toggle_user", "启用账号" if is_active else "禁用账号")
    commit_user_change(db)
    return user


def create_admin_if_not_exists(db: Session):
    admin = db.query(User).filter(User.role == UserRole.ADMIN).first()
    if not admin:
        try:
            admin = create_user(
                db=db,
                username="admin",
                password=DEFAULT_ADMIN_PASSWORD,
                role="admin",
                must_change_password=True,
            )
            # 不再把口令打进日志：日志会被收集、转发、贴进工单，等于二次泄露
            logger.info("默认管理员账号已创建（初始口令见文档，首次登录必须修改）")
        except ValueError as e:
            # 并发启动时复用刚建好的管理员，绝不把同名普通用户提升为管理员。
            admin = db.query(User).filter(User.role == UserRole.ADMIN).first()
            if admin:
                return admin
            if db.query(User.id).filter(User.username == "admin").first():
                raise ValueError("默认用户名已被占用，请由管理员检查账号配置") from e
            logger.warning("管理员初始化需使用兼容写入方式")
            # 注意 hash_password 返回 (hash, salt) 元组，必须拼成 "salt:hash" 才能过后续校验
            raw_hash, raw_salt = hash_password(DEFAULT_ADMIN_PASSWORD)
            admin = User(
                username="admin",
                password_hash=f"{raw_salt}:{raw_hash}",
                role=UserRole.ADMIN,
                is_active=True,
                must_change_password=True,
                created_at=utcnow()
            )
            db.add(admin)
            db.commit()
            db.refresh(admin)
            logger.info("默认管理员账号已创建(替代方式)")
    return admin


def mark_default_password_users(db: Session) -> list[str]:
    """把「还在用初始口令」的账号标记为必须改密。

    升级到强制改密的版本时，存量库里可能已经有一个用默认口令跑着的 admin。
    不能简单地把所有用户都置位（会误伤自己改过密码的人），所以逐个试算已知初始口令。
    返回被标记的用户名。
    """
    marked: list[str] = []
    for user in db.query(User).all():
        if getattr(user, "must_change_password", False):
            continue
        stored = user.password_hash or ""
        if ":" not in stored:
            continue
        salt, stored_hash = stored.split(":", 1)
        # 新建普通账号在写入和登录时检查默认口令，启动时只迁移旧摘要和管理员。
        if stored_hash.startswith("pbkdf2_sha256$") and user.role != UserRole.ADMIN:
            continue
        if any(verify_password(pwd, stored_hash, salt) for pwd in KNOWN_DEFAULT_PASSWORDS):
            user.must_change_password = True
            marked.append(user.username)
    if marked:
        db.commit()
        logger.warning("已要求 {} 个使用初始口令的账号下次登录修改", len(marked))
    return marked
