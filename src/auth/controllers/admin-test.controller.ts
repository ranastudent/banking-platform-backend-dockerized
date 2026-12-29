import type { Request, Response } from "express";

export const getAdminTest = (
  req: Request,
  res: Response,
): void => {
  res.status(200).json({
    success: true,
    data: {
      message: "Admin route accessed successfully",
      user: req.user && { id: req.user.id, email: req.user.email, role: req.user.role, status: req.user.status },
    },
    requestId: req.requestId,
  });
};