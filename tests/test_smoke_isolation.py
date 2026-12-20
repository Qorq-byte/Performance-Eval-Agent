"""即使绕过命令行直接导入回放函数，旧数据也不会被当成临时库。"""
import pytest

from tests import run_isolated_smoke as replay


def test_sqlite_replay_only_accepts_a_new_local_file(tmp_path):
    target = tmp_path / "test.sqlite"
    local = f"sqlite:///{target.as_posix()}"
    replay._verify_disposable_database(tmp_path, local)
    assert not target.exists()
    target.write_bytes(b"preserve-existing-test-data")
    with pytest.raises(RuntimeError, match="Refusing"):
        replay.replay(tmp_path, local)
    assert target.read_bytes() == b"preserve-existing-test-data"
    assert not (tmp_path / "app").exists()


@pytest.mark.parametrize("url", [
    "mysql+pymysql://root:synthetic@127.0.0.1:3306/ai_grade_test",
    "mysql+pymysql://root:synthetic@invalid.example:3306/ai_grade_test",
    "sqlite:///../test.sqlite", "sqlite:///test.sqlite?mode=rw", "sqlite:///:memory:",
])
def test_unissued_database_is_rejected_before_any_import_or_io(tmp_path, url):
    with pytest.raises(RuntimeError, match="Refusing") as caught:
        replay.replay(tmp_path, url)
    assert "synthetic" not in str(caught.value)
    assert not list(tmp_path.iterdir())


def test_existing_mysql_directory_rejected_before_launch(tmp_path):
    data = tmp_path / "mysql-data"
    data.mkdir()
    with pytest.raises(RuntimeError, match="Refusing"):
        with replay.isolated_mysql(tmp_path / "does-not-exist", tmp_path):
            pytest.fail("不得启动已有数据目录")
    assert list(tmp_path.iterdir()) == [data]
