import type { Request, Response } from "express";

export const getMe = (
  req: Request,
  res: Response,
): void => {
  res.status(200).json({
    success: true,
    // The session id stays internal; the devices page marks "This device" itself.
    data: req.user && { id: req.user.id, email: req.user.email, role: req.user.role, status: req.user.status },
    requestId: req.requestId,
  });
};