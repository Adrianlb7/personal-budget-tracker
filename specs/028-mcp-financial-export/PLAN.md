# 028 Implementation plan

Read one consistent owner-filtered database snapshot through a read-only RPC,
reuse the existing JSON export structure and write the resulting file to the
Mac's Downloads/Orba folder. Test full history, exact amounts, ownership and
file permissions using disposable data and a temporary output directory.
